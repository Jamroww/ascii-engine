import * as THREE from 'three';
import type { GlyphAtlas } from './GlyphAtlas';
import { createV2RenderConfig, type V2RenderConfig } from './V2RenderConfig';

const FULLSCREEN_VERTEX_SHADER = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

// Black Bloom Seed: 4-tap box-downsampled solid world + unoccluded character silhouettes.
const BLACK_SEED_FRAGMENT_SHADER = /* glsl */ `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D uWorldTex;
  uniform sampler2D uWorldMaskTex;
  uniform sampler2D uCharTex;
  uniform sampler2D uCharMaskTex;
  uniform vec2 uResolution;

  float sampleSeed(vec2 uv) {
    vec2 sUv = clamp(uv, vec2(0.0), vec2(1.0));
    float wSolid = texture2D(uWorldMaskTex, sUv).g * step(0.5, texture2D(uWorldTex, sUv).a);
    float cSolid = texture2D(uCharMaskTex, sUv).r * step(0.25, texture2D(uCharTex, sUv).a);
    return max(wSolid, cSolid);
  }

  void main() {
    // 4-tap box downsample across the full 4x4 full-res footprint so silhouette halos never pulse.
    vec2 off = vec2(1.0) / max(uResolution, vec2(1.0));
    float m = (
      sampleSeed(vUv + vec2(-off.x, -off.y)) +
      sampleSeed(vUv + vec2( off.x, -off.y)) +
      sampleSeed(vUv + vec2(-off.x,  off.y)) +
      sampleSeed(vUv + vec2( off.x,  off.y))
    ) * 0.25;
    gl_FragColor = vec4(m, m, m, 1.0);
  }
`;

// Separable 9-tap Gaussian blur (shared by quarter-res Black Bloom and Optical White Bloom).
const BLUR_FRAGMENT_SHADER = /* glsl */ `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D uInputTex;
  uniform vec2 uTexelSize;
  uniform vec2 uDirection;
  uniform float uRadius;

  void main() {
    vec2 stepUv = uTexelSize * uDirection * uRadius;
    vec3 sum = texture2D(uInputTex, vUv).rgb * 0.227027;
    sum += texture2D(uInputTex, vUv + stepUv * 1.0).rgb * 0.1945946;
    sum += texture2D(uInputTex, vUv - stepUv * 1.0).rgb * 0.1945946;
    sum += texture2D(uInputTex, vUv + stepUv * 2.0).rgb * 0.1216216;
    sum += texture2D(uInputTex, vUv - stepUv * 2.0).rgb * 0.1216216;
    sum += texture2D(uInputTex, vUv + stepUv * 3.0).rgb * 0.054054;
    sum += texture2D(uInputTex, vUv - stepUv * 3.0).rgb * 0.054054;
    sum += texture2D(uInputTex, vUv + stepUv * 4.0).rgb * 0.016216;
    sum += texture2D(uInputTex, vUv - stepUv * 4.0).rgb * 0.016216;
    gl_FragColor = vec4(sum, 1.0);
  }
`;

// Multi-Tier V2.2 Compositor:
// Smooth Dark Floor (unquantized groundRT), 8px World-Locked Water (calm ink + dynamic wakes),
// Typographic Grass, Quarter-Res Black Bloom Halo, Row 0 World Solids (1x), Row 1 Split-Locked
// Characters (2x: Player=player-locked, Enemies/NPCs=world-locked), Static 8px Row 0 Mist Overlay,
// Smooth Unquantized Drifting Fog, plus combat burst & parry flashes.
const COMPOSITE_FRAGMENT_SHADER = /* glsl */ `
  precision highp float;
  varying vec2 vUv;

  uniform sampler2D uGroundTex;
  uniform sampler2D uWaterBaseTex;
  uniform sampler2D uGrassTex;
  uniform sampler2D uCanopyTex;
  uniform sampler2D uAtmoTex;
  uniform sampler2D uWorldTex;
  uniform sampler2D uWorldMaskTex;
  uniform sampler2D uCharTex;
  uniform sampler2D uCharMaskTex;
  uniform sampler2D uBlackBloomTex;
  uniform sampler2D uAtlasTex;
  uniform float uHasCanopy;

  uniform vec2 uResolution;
  uniform vec2 uWorldCell;
  uniform vec2 uGroundCell;
  uniform vec2 uWaterCell;
  uniform vec2 uCharCell;
  uniform vec2 uFogCell;
  uniform vec2 uWorldAnchorPx;
  uniform vec2 uWorldOriginPx;
  uniform vec2 uCharAnchorPx;
  uniform vec2 uGroundOriginXZ;
  uniform vec2 uGroundDxXZ;
  uniform vec2 uGroundDyXZ;
  uniform vec2 uAtlasGrid;

  uniform vec3 uBgColor;
  uniform vec3 uGroundColor;
  uniform float uGroundDetail;
  uniform float uBlackPoint;
  uniform float uBlackBloomStrength;
  uniform float uGlyphSmoothing;
  uniform float uFogOpacity;
  uniform float uBurstGlow;
  uniform float uParryFlash;
  uniform int uWaterMode; // 1: true-ascii, 0: hybrid smooth
  uniform int uFogMode;   // 0/1: smooth mist + static 8px overlay, 2: smooth mist only

  const vec3 LUMA = vec3(0.299, 0.587, 0.114);

  // Soft ceiling for glyph-index selection so peak highlights settle smoothly on top glyphs
  // instead of flickering between the top 2-3 characters.
  float glyphShoulder(float luma) {
    return luma / (1.0 + luma * 0.25);
  }

  float staticHash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
  }

  float staticNoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(staticHash(i), staticHash(i + vec2(1.0, 0.0)), f.x),
      mix(staticHash(i + vec2(0.0, 1.0)), staticHash(i + vec2(1.0, 1.0)), f.x),
      f.y
    );
  }

  float staticFbm(vec2 p) {
    float v = 0.0;
    float a = 0.5;
    for (int i = 0; i < 3; i++) {
      v += a * staticNoise(p);
      p *= 2.02;
      a *= 0.5;
    }
    return v;
  }

  vec3 tonemap(vec3 c) {
    c = max(c, vec3(0.0));
    c = c / (c + vec3(0.45));
    return pow(c, vec3(1.0 / 2.2));
  }

  vec2 clampPx(vec2 px) {
    return clamp(px / uResolution, vec2(0.5) / uResolution, vec2(1.0) - vec2(0.5) / uResolution);
  }

  // Exact texel-center UV for discrete directional alpha codes in waterBaseRT (zero linear bleed).
  vec2 snapPx(vec2 px) {
    vec2 clamped = floor(clamp(px, vec2(0.0), max(vec2(0.0), uResolution - vec2(1.0))));
    return (clamped + vec2(0.5)) / max(uResolution, vec2(1.0));
  }

  // Quantize each tier's cell size to exact integer pixels (>= 2px) so grid
  // boundaries never swim across fractional pixels during movement.
  vec2 quantizeCell(vec2 rawCell) {
    return max(vec2(2.0), floor(rawCell + 0.5));
  }

  // Wrap the world/entity pixel anchor per tier inside the fragment shader so
  // world, ground, water, fog and characters never share a mismatched modulo.
  void evalLockedGrid(
    vec2 anchorPx,
    vec2 cellSize,
    out vec2 cellUv,
    out vec2 cellCenterPx
  ) {
    vec2 offset = mod(anchorPx, cellSize);
    vec2 rel = gl_FragCoord.xy - offset;
    vec2 cell = floor(rel / cellSize);
    cellUv = clamp((rel - cell * cellSize) / cellSize, vec2(0.0), vec2(1.0));
    cellCenterPx = (cell + 0.5) * cellSize + offset;
  }

  float sampleGlyphRaw(float rowIdx, float colIdx, vec2 uv) {
    vec2 safeUv = clamp(uv, vec2(0.03), vec2(0.97));
    vec2 atlasUv = vec2(
      (colIdx + safeUv.x) / uAtlasGrid.x,
      1.0 - ((rowIdx + 1.0 - safeUv.y) / uAtlasGrid.y)
    );
    return texture2D(uAtlasTex, atlasUv).a;
  }

  // 2x2 sub-pixel MSAA integration eliminates stroke pulsing during continuous sub-pixel panning.
  float sampleGlyphAASmooth(float rowIdx, float colIdx, vec2 cellUv, vec2 cellSize, float smoothing) {
    vec2 d = 0.25 / max(cellSize, vec2(1.0));
    float rawA = (
      sampleGlyphRaw(rowIdx, colIdx, cellUv + vec2(-d.x, -d.y)) +
      sampleGlyphRaw(rowIdx, colIdx, cellUv + vec2( d.x, -d.y)) +
      sampleGlyphRaw(rowIdx, colIdx, cellUv + vec2(-d.x,  d.y)) +
      sampleGlyphRaw(rowIdx, colIdx, cellUv + vec2( d.x,  d.y))
    ) * 0.25;
    float crispA = smoothstep(0.38, 0.58, rawA);
    float smoothA = smoothstep(0.14, 0.76, rawA);
    return mix(crispA, smoothA, clamp(smoothing, 0.0, 1.0));
  }

  float sampleGlyphAA(float rowIdx, float colIdx, vec2 cellUv, vec2 cellSize) {
    return sampleGlyphAASmooth(rowIdx, colIdx, cellUv, cellSize, uGlyphSmoothing);
  }

  // Configurable anti-pop transition prevents single-frame character flickers when luminance crosses glyph steps.
  float sampleGlyphSmooth(
    float rowIdx,
    float mappedLuma,
    vec2 cellUv,
    vec2 cellSize,
    float smoothing,
    float bandLo,
    float bandHi
  ) {
    float f = clamp(mappedLuma, 0.0, 1.0) * (uAtlasGrid.x - 1.0);
    float c0 = floor(f);
    float c1 = min(uAtlasGrid.x - 1.0, c0 + 1.0);
    float edgeBlend = smoothstep(bandLo, bandHi, fract(f)) * clamp(smoothing, 0.0, 1.0);
    float a0 = sampleGlyphAASmooth(rowIdx, c0, cellUv, cellSize, smoothing);
    if (edgeBlend < 0.005) return a0;
    float a1 = sampleGlyphAASmooth(rowIdx, c1, cellUv, cellSize, smoothing);
    return mix(a0, a1, edgeBlend);
  }

  float sampleGlyph(float rowIdx, float mappedLuma, vec2 cellUv, vec2 cellSize) {
    return sampleGlyphSmooth(rowIdx, mappedLuma, cellUv, cellSize, uGlyphSmoothing, 0.36, 0.64);
  }

  void main() {
    // ------------------------------------------------------------
    // 1. SMOOTH DARK FLOOR (direct unquantized groundRT composite, bypassing ASCII quantizer)
    // ------------------------------------------------------------
    vec4 groundSample = texture2D(uGroundTex, vUv);
    vec3 groundSmoothOut = mix(uBgColor, groundSample.rgb, groundSample.a);

    // ------------------------------------------------------------
    // 2. COARSE WORLD-LOCKED DIRECTIONAL ASCII RIVER (11px) OVER NEAR-BLACK BASE (#03060a)
    // ------------------------------------------------------------
    vec4 waterBaseSample = texture2D(uWaterBaseTex, vUv);
    vec3 waterSmoothCol = tonemap(waterBaseSample.rgb * 1.05);
    bool isWaterPixel = waterBaseSample.a > 0.14;

    vec3 waterVoidBg = vec3(0.0118, 0.0235, 0.0392); // #03060a near-black water base
    vec3 waterBacking = mix(waterVoidBg, waterSmoothCol * 0.26, 0.34);
    vec3 waterAsciiOut = waterBacking;
    bool isWaterAsciiCell = false;

    if (uWaterMode == 1 && isWaterPixel) {
      vec2 waCellSize = quantizeCell(uWaterCell);
      vec2 waCellUv;
      vec2 waBase;
      evalLockedGrid(uWorldAnchorPx, waCellSize, waCellUv, waBase);
      vec2 waOff = waCellSize * 0.24;

      // Exact texel-center taps prevent LinearFilter from blending discrete directional alpha codes.
      vec4 wa0 = texture2D(uWaterBaseTex, snapPx(waBase + vec2(-waOff.x, -waOff.y)));
      vec4 wa1 = texture2D(uWaterBaseTex, snapPx(waBase + vec2( waOff.x, -waOff.y)));
      vec4 wa2 = texture2D(uWaterBaseTex, snapPx(waBase + vec2(-waOff.x,  waOff.y)));
      vec4 wa3 = texture2D(uWaterBaseTex, snapPx(waBase + vec2( waOff.x,  waOff.y)));

      float v0 = step(0.14, wa0.a);
      float v1 = step(0.14, wa1.a);
      float v2 = step(0.14, wa2.a);
      float v3 = step(0.14, wa3.a);
      float vSum = v0 + v1 + v2 + v3;

      isWaterAsciiCell = true;
      if (vSum >= 1.0) {
        vec3 waLin = (wa0.rgb * v0 + wa1.rgb * v1 + wa2.rgb * v2 + wa3.rgb * v3) / max(vSum, 1.0);

        // Pick the directional glyph code from the brightest valid tap inside the coarse cell
        // so curving rock/player wake arcs never break up across 10-12px cells.
        float l0 = v0 > 0.5 ? dot(wa0.rgb, LUMA) : -1.0;
        float l1 = v1 > 0.5 ? dot(wa1.rgb, LUMA) : -1.0;
        float l2 = v2 > 0.5 ? dot(wa2.rgb, LUMA) : -1.0;
        float l3 = v3 > 0.5 ? dot(wa3.rgb, LUMA) : -1.0;
        float bestL = l0;
        float bestAlpha = wa0.a;
        vec3 bestRgb = wa0.rgb;
        if (l1 > bestL) { bestL = l1; bestAlpha = wa1.a; bestRgb = wa1.rgb; }
        if (l2 > bestL) { bestL = l2; bestAlpha = wa2.a; bestRgb = wa2.rgb; }
        if (l3 > bestL) { bestL = l3; bestAlpha = wa3.a; bestRgb = wa3.rgb; }

        // Preserve peak wake energy while averaging calm pockets smoothly.
        vec3 waPeakLin = mix(waLin, max(waLin, bestRgb), 0.65);
        bool isHighDetailWater = bestAlpha > 0.90;

        vec3 waTn = tonemap(waPeakLin * (isHighDetailWater ? 1.18 : 1.38));
        float waL = dot(waTn, LUMA);
        float dirCol = clamp(floor((bestAlpha - 0.155) / 0.09), 0.0, 7.0);
        bool isActiveWake = (!isHighDetailWater) && (dirCol >= 3.5);

        // Keep calm pockets dark & sparse; let bright curving wakes & eddies pop cleanly.
        float wBP = isHighDetailWater
          ? max(0.035, uBlackPoint * 0.65)
          : (isActiveWake ? 0.045 : 0.095);
        float glyphVis = smoothstep(wBP, wBP + (isActiveWake ? 0.05 : 0.08), waL);

        if (glyphVis > 0.005) {
          float waLGlyph = glyphShoulder(waL);
          float wMapped = clamp((waLGlyph - wBP) / max(0.08, 0.72 - wBP), 0.0, 1.0);
          float waGlyph = isHighDetailWater
            ? sampleGlyph(1.0, wMapped, waCellUv, waCellSize)
            : sampleGlyphAA(2.0, dirCol, waCellUv, waCellSize);
          vec3 chroma = waTn / max(max(waTn.r, max(waTn.g, waTn.b)), 0.001);
          vec3 fg = mix(waTn, chroma, isHighDetailWater ? 0.22 : 0.36);
          fg = mix(fg, vec3(0.92, 0.96, 1.0), smoothstep(isHighDetailWater ? 0.78 : 0.64, 0.95, waL));
          fg *= isHighDetailWater
            ? mix(0.40, 1.04, pow(wMapped, 1.08))
            : mix(0.32, 1.24, pow(wMapped, 1.02));
          float glyphOpacity = isHighDetailWater
            ? 0.86
            : (isActiveWake ? mix(0.55, 0.96, smoothstep(0.10, 0.55, wMapped)) : mix(0.22, 0.68, wMapped));
          waterAsciiOut = mix(waterBacking, fg, waGlyph * glyphVis * glyphOpacity);
        }
      }
    }

    vec3 baseCol = (uWaterMode == 1)
      ? (isWaterAsciiCell ? waterAsciiOut : groundSmoothOut)
      : (isWaterPixel ? waterSmoothCol : groundSmoothOut);

    // ------------------------------------------------------------
    // 3. FINE TYPOGRAPHIC GRASS & FLOWERS (\ | / ' , o * ·)
    // ------------------------------------------------------------
    vec4 grassSample = texture2D(uGrassTex, vUv);
    vec3 bg = mix(baseCol, grassSample.rgb, grassSample.a);

    // ------------------------------------------------------------
    // 4. BLACK BLOOM DARK HALO (Softly darkens ground, grass & water behind solids/chars)
    // ------------------------------------------------------------
    float blackHalo = texture2D(uBlackBloomTex, vUv).r;
    float haloDarken = clamp(blackHalo * uBlackBloomStrength, 0.0, 0.94);
    bg *= (1.0 - haloDarken);

    // ------------------------------------------------------------
    // 5. WORLD ASSETS (1x Coarse Ruins/Buildings/Trees on Row 0, Continuous World-Locked)
    // ------------------------------------------------------------
    vec2 wCellSize = quantizeCell(uWorldCell);
    vec2 wCellUv;
    vec2 wBase;
    evalLockedGrid(uWorldAnchorPx, wCellSize, wCellUv, wBase);
    vec2 wOff = wCellSize * 0.22;

    vec4 wS0 = texture2D(uWorldTex, clampPx(wBase + vec2(-wOff.x, -wOff.y)));
    vec4 wS1 = texture2D(uWorldTex, clampPx(wBase + vec2( wOff.x, -wOff.y)));
    vec4 wS2 = texture2D(uWorldTex, clampPx(wBase + vec2(-wOff.x,  wOff.y)));
    vec4 wS3 = texture2D(uWorldTex, clampPx(wBase + vec2( wOff.x,  wOff.y)));
    vec3 wCol = (wS0.rgb + wS1.rgb + wS2.rgb + wS3.rgb) * 0.25;
    float wAlpha = (wS0.a + wS1.a + wS2.a + wS3.a) * 0.25;

    // Sample all 4 symmetric corners of the world mask (matching wS0..wS3) so diagonal
    // building & tree edges never flicker between solid and translucent during panning.
    float wMaskB = max(
      texture2D(uWorldMaskTex, clampPx(wBase)).b,
      max(
        max(
          texture2D(uWorldMaskTex, clampPx(wBase + vec2(-wOff.x, -wOff.y))).b,
          texture2D(uWorldMaskTex, clampPx(wBase + vec2( wOff.x, -wOff.y))).b
        ),
        max(
          texture2D(uWorldMaskTex, clampPx(wBase + vec2(-wOff.x,  wOff.y))).b,
          texture2D(uWorldMaskTex, clampPx(wBase + vec2( wOff.x,  wOff.y))).b
        )
      )
    );

    // Solid world geometry has both worldMask.b and opaque alpha; translucent canopy
    // (skipDepthPrepass) has wMask.b == 0 and partial alpha so it blends see-through.
    bool isSolidWorld = (wMaskB > 0.2) && (wAlpha > 0.22);
    bool isTranslucentWorld = (!isSolidWorld) && (wAlpha > 0.03);

    vec3 comp = bg;
    if (isSolidWorld || isTranslucentWorld) {
      vec3 wTn = tonemap(wCol * 1.18);
      float wL = dot(wTn, LUMA);
      // Guarantee solid world assets never crush into featureless black holes below ~0.16 luma.
      if (isSolidWorld && wL < 0.16 && wAlpha > 0.35) {
        float liftFactor = 0.16 / max(wL, 0.04);
        wTn = mix(vec3(0.14, 0.16, 0.18), wTn * liftFactor, smoothstep(0.02, 0.10, wL));
        wL = dot(wTn, LUMA);
      }
      vec3 cellBacking = isSolidWorld ? mix(vec3(0.012, 0.015, 0.020), uBgColor, 0.55) : bg;
      vec3 worldAsciiOut = cellBacking;

      if (wL >= uBlackPoint) {
        float wLGlyph = glyphShoulder(wL);
        float mapped = clamp((wLGlyph - uBlackPoint) / max(0.05, 0.76 - uBlackPoint), 0.0, 1.0);
        float gAlpha = sampleGlyph(0.0, mapped, wCellUv, wCellSize);
        vec3 chroma = wTn / max(max(wTn.r, max(wTn.g, wTn.b)), 0.001);
        vec3 fg = mix(wTn, chroma, 0.34);
        fg = mix(fg, vec3(0.96, 0.98, 1.0), smoothstep(0.75, 0.96, wL));
        fg *= mix(0.24, 1.18, pow(mapped, 1.12));
        worldAsciiOut = mix(cellBacking, fg, gAlpha);
      }

      if (isSolidWorld) {
        comp = worldAsciiOut;
      } else {
        comp = mix(bg, worldAsciiOut, clamp(wAlpha * 1.45, 0.0, 0.55));
      }
    }

    // ------------------------------------------------------------
    // 6. SPLIT-LOCKED 2x FINE CHARACTER ASCII (Row 1, Zero Oscillation!)
    //    Player (charMask.g > 0.75) -> player-locked uCharAnchorPx
    //    Enemies / NPCs (charMask.g <= 0.75) -> world-locked uWorldAnchorPx
    // ------------------------------------------------------------
    vec2 cCellSize = quantizeCell(uCharCell);
    vec2 cOff = cCellSize * 0.25;

    vec2 pCellUv;
    vec2 pBase;
    evalLockedGrid(uCharAnchorPx, cCellSize, pCellUv, pBase);

    float pMaskG = max(
      texture2D(uCharMaskTex, clampPx(pBase)).g,
      max(
        max(
          texture2D(uCharMaskTex, clampPx(pBase + vec2(-cOff.x, -cOff.y))).g,
          texture2D(uCharMaskTex, clampPx(pBase + vec2( cOff.x, -cOff.y))).g
        ),
        max(
          texture2D(uCharMaskTex, clampPx(pBase + vec2(-cOff.x,  cOff.y))).g,
          texture2D(uCharMaskTex, clampPx(pBase + vec2( cOff.x,  cOff.y))).g
        )
      )
    );

    bool isPlayerChar = pMaskG > 0.75;
    vec2 cCellUv;
    vec2 cBase;
    if (isPlayerChar) {
      cCellUv = pCellUv;
      cBase = pBase;
    } else {
      evalLockedGrid(uWorldAnchorPx, cCellSize, cCellUv, cBase);
    }

    float cMaskPresent = max(
      texture2D(uCharMaskTex, clampPx(cBase)).r,
      max(
        max(
          texture2D(uCharMaskTex, clampPx(cBase + vec2(-cOff.x, -cOff.y))).r,
          texture2D(uCharMaskTex, clampPx(cBase + vec2( cOff.x, -cOff.y))).r
        ),
        max(
          texture2D(uCharMaskTex, clampPx(cBase + vec2(-cOff.x,  cOff.y))).r,
          texture2D(uCharMaskTex, clampPx(cBase + vec2( cOff.x,  cOff.y))).r
        )
      )
    );

    // 2x2 sub-cell box filter across charRT (LinearFilter) to smooth sharp moving highlights.
    vec4 cS0 = texture2D(uCharTex, clampPx(cBase + vec2(-cOff.x, -cOff.y)));
    vec4 cS1 = texture2D(uCharTex, clampPx(cBase + vec2( cOff.x, -cOff.y)));
    vec4 cS2 = texture2D(uCharTex, clampPx(cBase + vec2(-cOff.x,  cOff.y)));
    vec4 cS3 = texture2D(uCharTex, clampPx(cBase + vec2( cOff.x,  cOff.y)));
    vec3 cSum = cS0.rgb + cS1.rgb + cS2.rgb + cS3.rgb;
    float cAlpha = (cS0.a + cS1.a + cS2.a + cS3.a) * 0.25;

    bool isSolidChar = (cMaskPresent > 0.22) && (cAlpha > 0.12);
    bool isCharVfx = (!isSolidChar) && (cAlpha > 0.04);
    float charSmooth = clamp(uGlyphSmoothing + 0.20, 0.0, 1.0);

    if (isSolidChar) {
      vec3 cAvg = cSum * 0.25;
      // Gentle specular shoulder on enemy/NPC armor (e.g. The Ronin) so moving blades and
      // shoulders transition smoothly across 2x world-locked cells without glyph popping.
      if (!isPlayerChar) {
        float rawLuma = dot(cAvg, LUMA);
        if (rawLuma > 0.001) {
          float shoulderLuma = rawLuma / (1.0 + rawLuma * 0.35);
          cAvg *= shoulderLuma / rawLuma;
        }
      }

      vec3 cTn = tonemap(cAvg * 1.40);
      float cL = dot(cTn, LUMA);
      vec3 inkBg = vec3(0.010, 0.012, 0.016);
      float cBP = uBlackPoint * 0.72;

      if (cL >= cBP) {
        float cLGlyph = glyphShoulder(cL);
        float mapped = clamp((cLGlyph - cBP) / max(0.05, 0.74 - cBP), 0.0, 1.0);
        float gAlpha = sampleGlyphSmooth(1.0, mapped, cCellUv, cCellSize, charSmooth, 0.22, 0.78);
        vec3 chroma = cTn / max(max(cTn.r, max(cTn.g, cTn.b)), 0.001);
        vec3 fg = mix(cTn, chroma, 0.28);
        fg = mix(fg, vec3(1.0), smoothstep(isPlayerChar ? 0.68 : 0.74, 0.96, cL));
        fg *= mix(0.28, 1.24, pow(mapped, 1.06));
        comp = mix(inkBg, fg, gAlpha);
      } else {
        comp = inkBg;
      }
    } else if (isCharVfx) {
      // Translucent combat rings / shockwaves / telegraphs preserve clean transparency over ground.
      vec3 vfxTn = tonemap(cSum * 0.25 * 1.45);
      float vfxL = dot(vfxTn, LUMA);
      float mapped = clamp(glyphShoulder(vfxL) / 0.80, 0.0, 1.0);
      float gAlpha = sampleGlyphSmooth(1.0, mapped, cCellUv, cCellSize, charSmooth, 0.22, 0.78);
      comp = mix(comp, comp + vfxTn * 1.15, clamp(cAlpha * (0.45 + 0.55 * gAlpha), 0.0, 0.92));
    }

    // ------------------------------------------------------------
    // 6B. TYPOGRAPHIC \ | / SPIRE TREE CANOPY (Level 1 depth-tested over world & chars)
    // ------------------------------------------------------------
    float canopyAlpha = 0.0;
    if (uHasCanopy > 0.5) {
      vec4 canopySample = texture2D(uCanopyTex, vUv);
      canopyAlpha = canopySample.a;
      comp = mix(comp, canopySample.rgb, canopyAlpha);
    }

    // ------------------------------------------------------------
    // 7A. STATIC WORLD-LOCKED 8px ASCII MOSS/MIST OVERLAY (Row 0: Q/8/B/0/d/a)
    //     Non-animated world-space FBM mask — zero glyph flipping or flashing.
    // ------------------------------------------------------------
    bool isMeadow = (!isSolidWorld) && (!isSolidChar) && (!isWaterPixel) && (canopyAlpha < 0.25);
    if (uFogMode != 2 && isMeadow && uFogOpacity > 0.01) {
      vec2 mCellSize = quantizeCell(uFogCell);
      vec2 mCellUv;
      vec2 mBase;
      evalLockedGrid(uWorldAnchorPx, mCellSize, mCellUv, mBase);

      vec2 mNdc = (mBase / uResolution) * 2.0 - 1.0;
      vec2 mWorldXZ = uGroundOriginXZ + mNdc.x * uGroundDxXZ + mNdc.y * uGroundDyXZ;
      float mistField = staticFbm(mWorldXZ * 0.11 + vec2(4.2, -3.7));
      float mistPatch = smoothstep(0.47, 0.75, mistField);

      if (mistPatch > 0.01) {
        // Integer world-anchored cell index has +/-0.5 safety margin -> glyphs never flip on pan.
        vec2 mCellId = floor((mBase - uWorldOriginPx) / mCellSize);
        float colNorm = mix(0.56, 0.86, staticHash(mCellId));
        float colIdx = floor(colNorm * (uAtlasGrid.x - 1.0) + 0.5);
        float mGlyph = sampleGlyphAA(0.0, colIdx, mCellUv, mCellSize);
        float mOpacity = clamp(uFogOpacity / 0.7, 0.0, 1.2) * 0.28 * mistPatch * (1.0 - haloDarken * 0.65);
        vec3 mistGrey = vec3(0.424, 0.478, 0.510); // #6c7a82 muted cool grey
        comp = mix(comp, mistGrey, clamp(mGlyph * mOpacity, 0.0, 0.34));
      }
    }

    // ------------------------------------------------------------
    // 7B. SMOOTH, UNQUANTIZED DRIFTING FBM MIST (atmoRT, zero micro-ASCII flashing)
    // ------------------------------------------------------------
    vec4 at = texture2D(uAtmoTex, vUv);
    if (at.a > 0.004) {
      float fogAtten = (1.0 - haloDarken * 0.50) * (isSolidChar ? 0.25 : 1.0);
      comp = mix(comp, at.rgb, clamp(at.a * fogAtten, 0.0, 0.55));
    }

    // Combat feedback pulses: warm Radiant Burst / Flask glow + bright-white Parry flash.
    comp += vec3(0.30, 0.16, 0.04) * uBurstGlow;
    comp += vec3(0.90, 0.94, 1.00) * uParryFlash;

    gl_FragColor = vec4(comp, 1.0);
  }
`;

// Optical White Bloom bright-pass extract (Karis-weighted 4-tap downsample + 1.15 peak clamp + soft knee).
const WHITE_BRIGHT_FRAGMENT_SHADER = /* glsl */ `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D uInputTex;
  uniform vec2 uResolution;
  uniform float uThreshold;
  const vec3 LUMA = vec3(0.299, 0.587, 0.114);

  vec3 clampTapLuma(vec3 col) {
    float l = dot(col, LUMA);
    return l > 1.15 ? col * (1.15 / l) : col;
  }

  void main() {
    // Karis-weighted 4-tap downsample across the 4x4 full-res block: clamping each tap to
    // <= 1.15 luma and weighting by 1/(1+luma) stops single bright white pixels or dewdrops
    // from flashing quarter-res bloom blocks during movement.
    vec2 off = vec2(1.0) / max(uResolution, vec2(1.0));
    vec3 c0 = clampTapLuma(texture2D(uInputTex, clamp(vUv + vec2(-off.x, -off.y), vec2(0.0), vec2(1.0))).rgb);
    vec3 c1 = clampTapLuma(texture2D(uInputTex, clamp(vUv + vec2( off.x, -off.y), vec2(0.0), vec2(1.0))).rgb);
    vec3 c2 = clampTapLuma(texture2D(uInputTex, clamp(vUv + vec2(-off.x,  off.y), vec2(0.0), vec2(1.0))).rgb);
    vec3 c3 = clampTapLuma(texture2D(uInputTex, clamp(vUv + vec2( off.x,  off.y), vec2(0.0), vec2(1.0))).rgb);

    float w0 = 1.0 / (1.0 + dot(c0, LUMA));
    float w1 = 1.0 / (1.0 + dot(c1, LUMA));
    float w2 = 1.0 / (1.0 + dot(c2, LUMA));
    float w3 = 1.0 / (1.0 + dot(c3, LUMA));
    vec3 c = (c0 * w0 + c1 * w1 + c2 * w2 + c3 * w3) / max(w0 + w1 + w2 + w3, 0.0001);

    float luma = dot(c, LUMA);
    float knee = smoothstep(max(0.0, uThreshold - 0.12), uThreshold + 0.18, luma);
    gl_FragColor = vec4(c * knee, 1.0);
  }
`;

// Final Screen Output: subtle filmic micro-smoothing + tinted optical white bloom + vignette.
const FINAL_FRAGMENT_SHADER = /* glsl */ `
  precision highp float;
  varying vec2 vUv;
  uniform sampler2D uCompositeTex;
  uniform sampler2D uWhiteBloomTex;
  uniform vec2 uResolution;
  uniform float uWhiteBloomStrength;
  uniform float uGlyphSmoothing;
  uniform vec3 uBloomTint;

  void main() {
    vec3 center = texture2D(uCompositeTex, vUv).rgb;
    vec2 px = 0.65 / max(uResolution, vec2(1.0));
    vec3 soft = (
      center * 4.0
      + texture2D(uCompositeTex, vUv + vec2( px.x,  0.0)).rgb
      + texture2D(uCompositeTex, vUv + vec2(-px.x,  0.0)).rgb
      + texture2D(uCompositeTex, vUv + vec2( 0.0,  px.y)).rgb
      + texture2D(uCompositeTex, vUv + vec2( 0.0, -px.y)).rgb
    ) / 8.0;
    vec3 base = mix(center, soft, clamp(uGlyphSmoothing, 0.0, 1.0) * 0.42);
    vec3 bloom = texture2D(uWhiteBloomTex, vUv).rgb;

    vec3 outCol = base + bloom * uWhiteBloomStrength * uBloomTint;
    gl_FragColor = vec4(outCol, 1.0);
  }
`;

export interface AsciiPostRenderParams {
  renderer: THREE.WebGLRenderer;
  worldScene: THREE.Scene;
  worldCamera: THREE.OrthographicCamera;
  groundObject: THREE.Object3D | null;
  waterObject: THREE.Object3D | null;
  characterObjects: THREE.Object3D[];
  /** Player root encoded with G=1.0 in charMaskRT (player-locked); all other characterObjects get G=0.5 (world-locked). */
  playerObject?: THREE.Object3D | null;
  grassScene: THREE.Scene | null;
  /** Depth-tested Level 1 typographic spire canopy cards (empty/skipped on Level 2). */
  canopyScene?: THREE.Scene | null;
  atmoScene: THREE.Scene | null;
  weatherScene: THREE.Scene | null;
  overlayScene: THREE.Scene | null;
  playerPos: THREE.Vector2;
}

export class AsciiPostProcess {
  private readonly groundRT: THREE.WebGLRenderTarget;
  private readonly waterBaseRT: THREE.WebGLRenderTarget;
  private readonly worldRT: THREE.WebGLRenderTarget;
  private readonly worldMaskRT: THREE.WebGLRenderTarget;
  private readonly charRT: THREE.WebGLRenderTarget;
  private readonly charMaskRT: THREE.WebGLRenderTarget;
  private readonly grassRT: THREE.WebGLRenderTarget;
  private readonly canopyRT: THREE.WebGLRenderTarget;
  private readonly atmoRT: THREE.WebGLRenderTarget;
  private readonly compositeRT: THREE.WebGLRenderTarget;
  private readonly blackBloomA: THREE.WebGLRenderTarget;
  private readonly blackBloomB: THREE.WebGLRenderTarget;
  private readonly whiteBloomA: THREE.WebGLRenderTarget;
  private readonly whiteBloomB: THREE.WebGLRenderTarget;

  private readonly blackSeedScene = new THREE.Scene();
  private readonly blurScene = new THREE.Scene();
  private readonly compositeScene = new THREE.Scene();
  private readonly whiteBrightScene = new THREE.Scene();
  private readonly finalScene = new THREE.Scene();

  private readonly postCamera: THREE.OrthographicCamera;
  private readonly fullscreenGeometry: THREE.PlaneGeometry;

  private readonly blackSeedMaterial: THREE.ShaderMaterial;
  private readonly blurMaterial: THREE.ShaderMaterial;
  private readonly compositeMaterial: THREE.ShaderMaterial;
  private readonly whiteBrightMaterial: THREE.ShaderMaterial;
  private readonly finalMaterial: THREE.ShaderMaterial;

  private readonly depthOnlyMaterial: THREE.MeshBasicMaterial;
  private readonly worldSolidMaskMaterial: THREE.MeshBasicMaterial;
  private readonly playerCharMaskMaterial: THREE.MeshBasicMaterial;
  private readonly npcCharMaskMaterial: THREE.MeshBasicMaterial;

  private readonly projVec = new THREE.Vector3();
  private readonly rayNear = new THREE.Vector3();
  private readonly rayFar = new THREE.Vector3();
  private readonly groundOriginScratch = new THREE.Vector2();
  private readonly groundXScratch = new THREE.Vector2();
  private readonly groundYScratch = new THREE.Vector2();
  private readonly drawSize = new THREE.Vector2();
  private readonly clearColorScratch = new THREE.Color();

  // Cached scene visibility partition (rebuilt only on level load / entity add-remove)
  // and reusable scratch arrays so render() performs zero per-frame allocations or full traversals.
  private sceneCacheValid = false;
  private cachedScene: THREE.Scene | null = null;
  private cachedTopChildCount = -1;
  private cachedGroundObj: THREE.Object3D | null = null;
  private cachedWaterObj: THREE.Object3D | null = null;
  private readonly cachedCharObjs: THREE.Object3D[] = [];
  private readonly cachedWorldTopRoots: THREE.Object3D[] = [];
  private readonly cachedWorldTopChildCounts: number[] = [];
  private readonly cachedNonCharRoots: THREE.Object3D[] = [];
  private readonly cachedCharAncestors: THREE.Object3D[] = [];
  private readonly cachedCharAncestorCounts: number[] = [];
  private readonly cachedCharAncestorFirst: Array<THREE.Object3D | null> = [];
  private readonly cachedCharAncestorLast: Array<THREE.Object3D | null> = [];
  private readonly charRootSet = new Set<THREE.Object3D>();
  private readonly charAncestorSet = new Set<THREE.Object3D>();

  private readonly activeSkipDepthMeshes: THREE.Object3D[] = [];
  private readonly prevCharVisible: boolean[] = [];
  private readonly npcRoots: THREE.Object3D[] = [];
  private readonly npcVis: boolean[] = [];
  private readonly hiddenScratch: THREE.Object3D[] = [];
  private readonly hiddenTransChar: THREE.Object3D[] = [];
  private readonly traverseStack: THREE.Object3D[] = [];

  private config: V2RenderConfig;

  constructor(atlas: GlyphAtlas, initialConfig?: Partial<V2RenderConfig>) {
    this.config = createV2RenderConfig(initialConfig);

    const linearDepth: THREE.RenderTargetOptions = {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
      format: THREE.RGBAFormat,
      depthBuffer: true,
    };
    const flatLinear: THREE.RenderTargetOptions = {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
      format: THREE.RGBAFormat,
      depthBuffer: false,
    };

    this.groundRT = new THREE.WebGLRenderTarget(1, 1, linearDepth);
    this.waterBaseRT = new THREE.WebGLRenderTarget(1, 1, linearDepth);
    this.worldRT = new THREE.WebGLRenderTarget(1, 1, linearDepth);
    this.worldMaskRT = new THREE.WebGLRenderTarget(1, 1, linearDepth);
    this.charRT = new THREE.WebGLRenderTarget(1, 1, linearDepth);
    this.charMaskRT = new THREE.WebGLRenderTarget(1, 1, linearDepth);
    this.grassRT = new THREE.WebGLRenderTarget(1, 1, linearDepth);
    this.canopyRT = new THREE.WebGLRenderTarget(1, 1, linearDepth);
    this.atmoRT = new THREE.WebGLRenderTarget(1, 1, linearDepth);
    this.compositeRT = new THREE.WebGLRenderTarget(1, 1, linearDepth);
    this.blackBloomA = new THREE.WebGLRenderTarget(1, 1, flatLinear);
    this.blackBloomB = new THREE.WebGLRenderTarget(1, 1, flatLinear);
    this.whiteBloomA = new THREE.WebGLRenderTarget(1, 1, flatLinear);
    this.whiteBloomB = new THREE.WebGLRenderTarget(1, 1, flatLinear);

    this.postCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.fullscreenGeometry = new THREE.PlaneGeometry(2, 2);

    this.blackSeedMaterial = new THREE.ShaderMaterial({
      vertexShader: FULLSCREEN_VERTEX_SHADER,
      fragmentShader: BLACK_SEED_FRAGMENT_SHADER,
      uniforms: {
        uWorldTex: { value: this.worldRT.texture },
        uWorldMaskTex: { value: this.worldMaskRT.texture },
        uCharTex: { value: this.charRT.texture },
        uCharMaskTex: { value: this.charMaskRT.texture },
        uResolution: { value: new THREE.Vector2(1, 1) },
      },
      depthTest: false,
      depthWrite: false,
    });
    const blackSeedQuad = new THREE.Mesh(this.fullscreenGeometry, this.blackSeedMaterial);
    blackSeedQuad.frustumCulled = false;
    this.blackSeedScene.add(blackSeedQuad);

    this.blurMaterial = new THREE.ShaderMaterial({
      vertexShader: FULLSCREEN_VERTEX_SHADER,
      fragmentShader: BLUR_FRAGMENT_SHADER,
      uniforms: {
        uInputTex: { value: this.blackBloomA.texture },
        uTexelSize: { value: new THREE.Vector2(1, 1) },
        uDirection: { value: new THREE.Vector2(1, 0) },
        uRadius: { value: this.config.blackBloomRadius },
      },
      depthTest: false,
      depthWrite: false,
    });
    const blurQuad = new THREE.Mesh(this.fullscreenGeometry, this.blurMaterial);
    blurQuad.frustumCulled = false;
    this.blurScene.add(blurQuad);

    this.compositeMaterial = new THREE.ShaderMaterial({
      vertexShader: FULLSCREEN_VERTEX_SHADER,
      fragmentShader: COMPOSITE_FRAGMENT_SHADER,
      uniforms: {
        uGroundTex: { value: this.groundRT.texture },
        uWaterBaseTex: { value: this.waterBaseRT.texture },
        uGrassTex: { value: this.grassRT.texture },
        uCanopyTex: { value: this.canopyRT.texture },
        uHasCanopy: { value: 0.0 },
        uAtmoTex: { value: this.atmoRT.texture },
        uWorldTex: { value: this.worldRT.texture },
        uWorldMaskTex: { value: this.worldMaskRT.texture },
        uCharTex: { value: this.charRT.texture },
        uCharMaskTex: { value: this.charMaskRT.texture },
        uBlackBloomTex: { value: this.blackBloomA.texture },
        uAtlasTex: { value: atlas.texture },
        uResolution: { value: new THREE.Vector2(1, 1) },
        uWorldCell: { value: new THREE.Vector2(4, 6) },
        uGroundCell: { value: new THREE.Vector2(3, 4) },
        uWaterCell: { value: new THREE.Vector2(11, 16) },
        uCharCell: { value: new THREE.Vector2(2, 3) },
        uFogCell: { value: new THREE.Vector2(8, 11) },
        uWorldAnchorPx: { value: new THREE.Vector2(0, 0) },
        uWorldOriginPx: { value: new THREE.Vector2(0, 0) },
        uCharAnchorPx: { value: new THREE.Vector2(0, 0) },
        uGroundOriginXZ: { value: new THREE.Vector2(0, 0) },
        uGroundDxXZ: { value: new THREE.Vector2(1, 0) },
        uGroundDyXZ: { value: new THREE.Vector2(0, 1) },
        uAtlasGrid: { value: new THREE.Vector2(atlas.cols, atlas.rows) },
        uBgColor: { value: new THREE.Color('#060a10') },
        uGroundColor: { value: new THREE.Color(this.config.groundColor) },
        uGroundDetail: { value: this.config.groundDetail },
        uBlackPoint: { value: this.config.contrastBlackPoint },
        uBlackBloomStrength: { value: this.config.blackBloomStrength },
        uGlyphSmoothing: { value: this.config.glyphSmoothing },
        uFogOpacity: { value: this.config.fogOpacity },
        uBurstGlow: { value: 0 },
        uParryFlash: { value: 0 },
        uWaterMode: { value: this.config.waterMode === 'true-ascii' ? 1 : 0 },
        uFogMode: { value: this.fogModeToInt(this.config.fogMode) },
      },
      depthTest: false,
      depthWrite: false,
    });
    const compositeQuad = new THREE.Mesh(this.fullscreenGeometry, this.compositeMaterial);
    compositeQuad.frustumCulled = false;
    this.compositeScene.add(compositeQuad);

    this.whiteBrightMaterial = new THREE.ShaderMaterial({
      vertexShader: FULLSCREEN_VERTEX_SHADER,
      fragmentShader: WHITE_BRIGHT_FRAGMENT_SHADER,
      uniforms: {
        uInputTex: { value: this.compositeRT.texture },
        uResolution: { value: new THREE.Vector2(1, 1) },
        uThreshold: { value: this.config.whiteBloomThreshold },
      },
      depthTest: false,
      depthWrite: false,
    });
    const whiteBrightQuad = new THREE.Mesh(this.fullscreenGeometry, this.whiteBrightMaterial);
    whiteBrightQuad.frustumCulled = false;
    this.whiteBrightScene.add(whiteBrightQuad);

    this.finalMaterial = new THREE.ShaderMaterial({
      vertexShader: FULLSCREEN_VERTEX_SHADER,
      fragmentShader: FINAL_FRAGMENT_SHADER,
      uniforms: {
        uCompositeTex: { value: this.compositeRT.texture },
        uWhiteBloomTex: { value: this.whiteBloomA.texture },
        uResolution: { value: new THREE.Vector2(1, 1) },
        uWhiteBloomStrength: { value: this.config.whiteBloomStrength },
        uGlyphSmoothing: { value: this.config.glyphSmoothing },
        uBloomTint: { value: new THREE.Color('#cfe2ff') },
      },
      depthTest: false,
      depthWrite: false,
    });
    const finalQuad = new THREE.Mesh(this.fullscreenGeometry, this.finalMaterial);
    finalQuad.frustumCulled = false;
    this.finalScene.add(finalQuad);

    this.depthOnlyMaterial = new THREE.MeshBasicMaterial({
      colorWrite: false,
      depthWrite: true,
      side: THREE.DoubleSide,
    });
    this.worldSolidMaskMaterial = new THREE.MeshBasicMaterial({
      color: 0x00ffff,
      side: THREE.DoubleSide,
    });
    // Linear RGB channels in charMaskRT: R=1.0 marks solid char; G=1.0 = Player (player-locked),
    // G=0.5 = Enemies/NPCs (world-locked). Constructed via (r,g,b) to bypass sRGB->linear gamma.
    this.playerCharMaskMaterial = new THREE.MeshBasicMaterial({
      color: new THREE.Color(1.0, 1.0, 0.0),
      side: THREE.DoubleSide,
    });
    this.npcCharMaskMaterial = new THREE.MeshBasicMaterial({
      color: new THREE.Color(1.0, 0.5, 0.0),
      side: THREE.DoubleSide,
    });
  }

  private fogModeToInt(mode: V2RenderConfig['fogMode']): number {
    if (mode === 'micro-ascii') return 0;
    if (mode === 'fine-ascii') return 1;
    return 2;
  }

  public setConfig(config: V2RenderConfig, renderer?: THREE.WebGLRenderer): void {
    this.config = { ...config };
    const u = this.compositeMaterial.uniforms;
    u.uGroundDetail.value = config.groundDetail;
    u.uBlackPoint.value = config.contrastBlackPoint;
    u.uBlackBloomStrength.value = config.blackBloomStrength;
    u.uGlyphSmoothing.value = config.glyphSmoothing;
    u.uFogOpacity.value = config.fogOpacity;
    u.uWaterMode.value = config.waterMode === 'true-ascii' ? 1 : 0;
    u.uFogMode.value = this.fogModeToInt(config.fogMode);

    this.whiteBrightMaterial.uniforms.uThreshold.value = config.whiteBloomThreshold;
    this.finalMaterial.uniforms.uWhiteBloomStrength.value = config.whiteBloomStrength;
    this.finalMaterial.uniforms.uGlyphSmoothing.value = config.glyphSmoothing;

    if (renderer) {
      this.updateCellSizes(renderer.getPixelRatio());
    }
  }

  private static gcd(a: number, b: number): number {
    let x = Math.abs(Math.floor(a + 0.5));
    let y = Math.abs(Math.floor(b + 0.5));
    while (y !== 0) {
      const t = x % y;
      x = y;
      y = t;
    }
    return x || 1;
  }

  private static lcm(a: number, b: number): number {
    const ia = Math.max(1, Math.floor(a + 0.5));
    const ib = Math.max(1, Math.floor(b + 0.5));
    return (ia / AsciiPostProcess.gcd(ia, ib)) * ib;
  }

  private updateCellSizes(dpr: number): void {
    const c = this.config;
    // Quantize every tier to clean integer pixel dimensions (>= 2px) matching
    // GLSL `max(2.0, floor(cellSize + 0.5))` so cell boundaries never swim across
    // fractional pixels during continuous camera motion.
    const quantize = (value: number, minPx = 2): number =>
      Math.max(minPx, Math.floor(value + 0.5));

    const wX = quantize(c.worldCellSize * dpr, 4);
    const wY = quantize(c.worldCellSize * 1.42 * dpr, 6);

    const cX = quantize(wX / c.charDensity, 2);
    const cY = quantize(wY / c.charDensity, 3);

    const gX = quantize(wX / c.groundDensity, 2);
    const gY = quantize(wY / c.groundDensity, 3);

    // Coarse world-locked directional ASCII water grid (11px — ~half fidelity of 4px world grid).
    const waterCellSize = 11.0;
    const waX = quantize(waterCellSize * dpr, 10);
    const waY = quantize(waterCellSize * 1.42 * dpr, 14);

    const staticMistCellSize = 8.0;
    const fX = quantize(staticMistCellSize * dpr, 8);
    const fY = quantize(staticMistCellSize * 1.42 * dpr, 11);

    const u = this.compositeMaterial.uniforms;
    (u.uWorldCell.value as THREE.Vector2).set(wX, wY);
    (u.uCharCell.value as THREE.Vector2).set(cX, cY);
    (u.uGroundCell.value as THREE.Vector2).set(gX, gY);
    (u.uWaterCell.value as THREE.Vector2).set(waX, waY);
    (u.uFogCell.value as THREE.Vector2).set(fX, fY);
  }

  public setSize(renderer: THREE.WebGLRenderer): void {
    renderer.getDrawingBufferSize(this.drawSize);
    const width = this.drawSize.x;
    const height = this.drawSize.y;
    if (width <= 0 || height <= 0) return;

    this.groundRT.setSize(width, height);
    this.waterBaseRT.setSize(width, height);
    this.worldRT.setSize(width, height);
    this.worldMaskRT.setSize(width, height);
    this.charRT.setSize(width, height);
    this.charMaskRT.setSize(width, height);
    this.grassRT.setSize(width, height);
    this.canopyRT.setSize(width, height);
    // Smooth unquantized drifting fog runs at half-res (0.5x), cutting its fill-rate by 75%.
    const halfWidth = Math.max(1, Math.floor(width / 2));
    const halfHeight = Math.max(1, Math.floor(height / 2));
    this.atmoRT.setSize(halfWidth, halfHeight);
    this.compositeRT.setSize(width, height);

    const bloomWidth = Math.max(1, Math.floor(width / 4));
    const bloomHeight = Math.max(1, Math.floor(height / 4));
    this.blackBloomA.setSize(bloomWidth, bloomHeight);
    this.blackBloomB.setSize(bloomWidth, bloomHeight);
    this.whiteBloomA.setSize(bloomWidth, bloomHeight);
    this.whiteBloomB.setSize(bloomWidth, bloomHeight);

    (this.blurMaterial.uniforms.uTexelSize.value as THREE.Vector2).set(
      1 / bloomWidth,
      1 / bloomHeight,
    );
    (this.blackSeedMaterial.uniforms.uResolution.value as THREE.Vector2).set(width, height);
    (this.whiteBrightMaterial.uniforms.uResolution.value as THREE.Vector2).set(width, height);
    (this.compositeMaterial.uniforms.uResolution.value as THREE.Vector2).set(width, height);
    (this.finalMaterial.uniforms.uResolution.value as THREE.Vector2).set(width, height);

    this.updateCellSizes(renderer.getPixelRatio());
  }

  public setBurstGlow(amount: number): void {
    this.compositeMaterial.uniforms.uBurstGlow.value = amount;
  }

  public setParryFlash(amount: number): void {
    this.compositeMaterial.uniforms.uParryFlash.value = amount;
  }

  /** Void colour shown below the black point and between glyphs (Settings Color Wheel). */
  public setBgColor(color: THREE.Color): void {
    (this.compositeMaterial.uniforms.uBgColor.value as THREE.Color).copy(color);
  }

  /** Ground tint used for micro-ASCII ground void floor (Settings Color Wheel). */
  public setGroundColor(color: THREE.Color): void {
    (this.compositeMaterial.uniforms.uGroundColor.value as THREE.Color).copy(color);
  }

  /** Tint applied to the quarter-res optical white bloom pass (Settings Color Wheel). */
  public setBloomTint(color: THREE.Color): void {
    (this.finalMaterial.uniforms.uBloomTint.value as THREE.Color).copy(color);
  }

  /**
   * Continuous floating-point world/entity grid lock (zero discrete Math.floor snaps).
   * Projects fixed world origin (0, 0, 0) into exact WebGL framebuffer pixel coordinates
   * `(ndc * 0.5 + 0.5) * uResolution`. When the camera moves north (world -Z), projected
   * `wPy` decreases by the exact same pixel delta as `gl_FragCoord.y`, keeping glyphs
   * glued to ground/water with zero sliding. Never pre-modulos by a single tier's cell
   * size: wraps only by the exact integer common multiple of all world-locked tier sizes
   * (for float32 precision) and lets the fragment shader apply `mod(uWorldAnchorPx, tierCell)`
   * independently per tier.
   */
  /** Mark the cached scene visibility partition dirty (call after level load or entity add/remove). */
  public invalidateSceneCache(): void {
    this.sceneCacheValid = false;
  }

  /** Intersect an orthographic camera NDC coordinate with the y = 0 ground plane (zero allocations). */
  private intersectGroundXZ(
    camera: THREE.OrthographicCamera,
    ndcX: number,
    ndcY: number,
    out: THREE.Vector2,
  ): void {
    this.rayNear.set(ndcX, ndcY, -1).unproject(camera);
    this.rayFar.set(ndcX, ndcY, 1).unproject(camera);
    const dy = this.rayFar.y - this.rayNear.y;
    const t = Math.abs(dy) > 1e-6 ? -this.rayNear.y / dy : 0;
    out.set(
      this.rayNear.x + t * (this.rayFar.x - this.rayNear.x),
      this.rayNear.z + t * (this.rayFar.z - this.rayNear.z),
    );
  }

  private updateGridLockOffsets(
    renderer: THREE.WebGLRenderer,
    worldCamera: THREE.OrthographicCamera,
    playerPos: THREE.Vector2,
    playerY = 0,
  ): void {
    const u = this.compositeMaterial.uniforms;
    worldCamera.updateMatrixWorld(true);

    // Always update orthographic screen->ground XZ affine basis for the static 8px mist mask.
    this.intersectGroundXZ(worldCamera, 0, 0, this.groundOriginScratch);
    this.intersectGroundXZ(worldCamera, 1, 0, this.groundXScratch);
    this.intersectGroundXZ(worldCamera, 0, 1, this.groundYScratch);
    const ox = this.groundOriginScratch.x;
    const oz = this.groundOriginScratch.y;
    (u.uGroundOriginXZ.value as THREE.Vector2).set(ox, oz);
    (u.uGroundDxXZ.value as THREE.Vector2).set(this.groundXScratch.x - ox, this.groundXScratch.y - oz);
    (u.uGroundDyXZ.value as THREE.Vector2).set(this.groundYScratch.x - ox, this.groundYScratch.y - oz);

    if (this.config.gridLockMode !== 'entity-world') {
      (u.uWorldAnchorPx.value as THREE.Vector2).set(0, 0);
      (u.uWorldOriginPx.value as THREE.Vector2).set(0, 0);
      (u.uCharAnchorPx.value as THREE.Vector2).set(0, 0);
      return;
    }

    renderer.getDrawingBufferSize(this.drawSize);
    const width = this.drawSize.x;
    const height = this.drawSize.y;
    if (width <= 0 || height <= 0) return;

    const contMod = (px: number, period: number): number => ((px % period) + period) % period;

    // 1. World / Ground / Water / Fog / World-Locked Enemies anchored continuously to world origin (0, 0, 0).
    this.projVec.set(0, 0, 0).project(worldCamera);
    const wPx = (this.projVec.x * 0.5 + 0.5) * width;
    const wPy = (this.projVec.y * 0.5 + 0.5) * height;
    (u.uWorldOriginPx.value as THREE.Vector2).set(wPx, wPy);

    const wc = u.uWorldCell.value as THREE.Vector2;
    const gc = u.uGroundCell.value as THREE.Vector2;
    const wac = u.uWaterCell.value as THREE.Vector2;
    const fc = u.uFogCell.value as THREE.Vector2;
    const cc = u.uCharCell.value as THREE.Vector2;

    const lcmX = AsciiPostProcess.lcm(
      AsciiPostProcess.lcm(AsciiPostProcess.lcm(wc.x, gc.x), AsciiPostProcess.lcm(wac.x, fc.x)),
      cc.x,
    );
    const lcmY = AsciiPostProcess.lcm(
      AsciiPostProcess.lcm(AsciiPostProcess.lcm(wc.y, gc.y), AsciiPostProcess.lcm(wac.y, fc.y)),
      cc.y,
    );

    const anchorX = lcmX <= 65536 ? contMod(wPx, lcmX) : wPx;
    const anchorY = lcmY <= 65536 ? contMod(wPy, lcmY) : wPy;
    (u.uWorldAnchorPx.value as THREE.Vector2).set(anchorX, anchorY);

    // 2. Player 2x ASCII grid anchored continuously to the player's projected torso.
    this.projVec.set(playerPos.x, playerY + 0.9, -playerPos.y).project(worldCamera);
    const cPx = (this.projVec.x * 0.5 + 0.5) * width;
    const cPy = (this.projVec.y * 0.5 + 0.5) * height;
    (u.uCharAnchorPx.value as THREE.Vector2).set(cPx, cPy);
  }

  /** O(1) check whether the cached scene visibility lists are still in sync with `worldScene`. */
  private isSceneCacheCurrent(
    worldScene: THREE.Scene,
    groundObject: THREE.Object3D | null,
    waterObject: THREE.Object3D | null,
    characterObjects: THREE.Object3D[],
  ): boolean {
    if (!this.sceneCacheValid) return false;
    if (this.cachedScene !== worldScene) return false;
    if (this.cachedTopChildCount !== worldScene.children.length) return false;
    if (this.cachedGroundObj !== groundObject || this.cachedWaterObj !== waterObject) return false;
    if (this.cachedCharObjs.length !== characterObjects.length) return false;
    for (let i = 0; i < characterObjects.length; i++) {
      if (this.cachedCharObjs[i] !== characterObjects[i]) return false;
    }
    for (let i = 0; i < this.cachedCharAncestors.length; i++) {
      const anc = this.cachedCharAncestors[i];
      const len = anc.children.length;
      if (len !== this.cachedCharAncestorCounts[i]) return false;
      const first = len > 0 ? anc.children[0] : null;
      const last = len > 0 ? anc.children[len - 1] : null;
      if (first !== this.cachedCharAncestorFirst[i] || last !== this.cachedCharAncestorLast[i]) {
        return false;
      }
    }
    for (let i = 0; i < this.cachedWorldTopRoots.length; i++) {
      if (this.cachedWorldTopRoots[i].children.length !== this.cachedWorldTopChildCounts[i]) {
        return false;
      }
    }
    return true;
  }

  /**
   * Rebuild cached visibility lists once after level load / entity edits.
   * Eliminates 5+ full-scene `.traverse()` calls and temporary Set/Array allocations every frame.
   */
  private rebuildSceneCache(
    worldScene: THREE.Scene,
    groundObject: THREE.Object3D | null,
    waterObject: THREE.Object3D | null,
    characterObjects: THREE.Object3D[],
  ): void {
    this.cachedScene = worldScene;
    this.cachedTopChildCount = worldScene.children.length;
    this.cachedGroundObj = groundObject;
    this.cachedWaterObj = waterObject;

    this.cachedCharObjs.length = characterObjects.length;
    this.charRootSet.clear();
    this.charAncestorSet.clear();
    for (let i = 0; i < characterObjects.length; i++) {
      const co = characterObjects[i];
      this.cachedCharObjs[i] = co;
      this.charRootSet.add(co);
      let p = co.parent;
      while (p && p !== worldScene) {
        this.charAncestorSet.add(p);
        p = p.parent;
      }
    }

    this.cachedCharAncestors.length = 0;
    this.cachedCharAncestorCounts.length = 0;
    this.cachedCharAncestorFirst.length = 0;
    this.cachedCharAncestorLast.length = 0;
    for (const anc of this.charAncestorSet) {
      this.cachedCharAncestors.push(anc);
      const len = anc.children.length;
      this.cachedCharAncestorCounts.push(len);
      this.cachedCharAncestorFirst.push(len > 0 ? anc.children[0] : null);
      this.cachedCharAncestorLast.push(len > 0 ? anc.children[len - 1] : null);
    }

    // 1. Minimal top-level non-light world roots (excluding ground/water/direct character roots).
    //    Hiding these isolates groundRT / waterBaseRT in O(top-level children) instead of traversing.
    this.cachedWorldTopRoots.length = 0;
    this.cachedWorldTopChildCounts.length = 0;
    const topChildren = worldScene.children;
    for (let i = 0; i < topChildren.length; i++) {
      const child = topChildren[i];
      if ((child as THREE.Light).isLight) continue;
      if (child === groundObject || child === waterObject) continue;
      if (this.charRootSet.has(child)) continue;
      this.cachedWorldTopRoots.push(child);
      this.cachedWorldTopChildCounts.push(child.children.length);
    }

    // 2. Minimal non-character world roots: stop descending as soon as a subtree contains no characters.
    //    For e.g. worldModels.object3D (which contains NPCs), descends one level to collect non-NPC models.
    this.cachedNonCharRoots.length = 0;
    const stack = this.traverseStack;
    stack.length = 0;
    for (let i = 0; i < topChildren.length; i++) {
      const child = topChildren[i];
      if ((child as THREE.Light).isLight) continue;
      if (child === groundObject || child === waterObject) continue;
      if (this.charRootSet.has(child)) continue;
      stack.push(child);
    }
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (this.charAncestorSet.has(node)) {
        const ch = node.children;
        for (let i = 0; i < ch.length; i++) {
          const c = ch[i];
          if ((c as THREE.Light).isLight) continue;
          if (c === groundObject || c === waterObject) continue;
          if (this.charRootSet.has(c)) continue;
          stack.push(c);
        }
      } else {
        this.cachedNonCharRoots.push(node);
      }
    }

    this.sceneCacheValid = true;
  }

  /**
   * Collect all currently-visible world nodes flagged `userData.skipDepthPrepass === true`
   * (e.g. Level 2's overhead sunset tree canopy) so they are excluded from `worldMaskRT`,
   * black bloom, and depth prepasses even if added or toggled dynamically.
   */
  private collectActiveSkipDepthMeshes(): void {
    this.activeSkipDepthMeshes.length = 0;
    const stack = this.traverseStack;
    stack.length = 0;
    for (let i = 0; i < this.cachedNonCharRoots.length; i++) {
      const root = this.cachedNonCharRoots[i];
      if (root.visible) stack.push(root);
    }
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (!node.visible) continue;
      if (node.userData.skipDepthPrepass === true) {
        this.activeSkipDepthMeshes.push(node);
        continue;
      }
      const ch = node.children;
      for (let i = 0; i < ch.length; i++) {
        if (ch[i].visible) stack.push(ch[i]);
      }
    }
  }

  /** Hide currently-visible entries in `nodes`, recording them in `this.hiddenScratch` for restore. */
  private hideList(nodes: THREE.Object3D[]): void {
    this.hiddenScratch.length = 0;
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      if (node.visible) {
        node.visible = false;
        this.hiddenScratch.push(node);
      }
    }
  }

  /** Restore all entries hidden by the last `hideList()` call. */
  private restoreHidden(): void {
    for (let i = 0; i < this.hiddenScratch.length; i++) {
      this.hiddenScratch[i].visible = true;
    }
    this.hiddenScratch.length = 0;
  }

  /** Hide transparent meshes inside `roots` during opaque silhouette mask pass (iterative, zero allocs). */
  private hideTransparentInRoots(roots: THREE.Object3D[]): void {
    this.hiddenTransChar.length = 0;
    const stack = this.traverseStack;
    stack.length = 0;
    for (let i = 0; i < roots.length; i++) {
      const r = roots[i];
      if (r.visible) stack.push(r);
    }
    while (stack.length > 0) {
      const obj = stack.pop()!;
      if (!obj.visible) continue;
      const mesh = obj as THREE.Mesh;
      if (mesh.isMesh) {
        const mat = mesh.material;
        let isTransparent = false;
        if (Array.isArray(mat)) {
          isTransparent = mat.length > 0;
          for (let m = 0; m < mat.length; m++) {
            if (!(mat[m].transparent && mat[m].opacity < 0.85)) {
              isTransparent = false;
              break;
            }
          }
        } else {
          isTransparent = mat.transparent && mat.opacity < 0.85;
        }
        if (isTransparent) {
          obj.visible = false;
          this.hiddenTransChar.push(obj);
          continue;
        }
      }
      const ch = obj.children;
      for (let i = 0; i < ch.length; i++) {
        if (ch[i].visible) stack.push(ch[i]);
      }
    }
  }

  public render(params: AsciiPostRenderParams): void {
    const {
      renderer,
      worldScene,
      worldCamera,
      groundObject,
      waterObject,
      characterObjects,
      playerObject,
      grassScene,
      canopyScene,
      atmoScene,
      weatherScene,
      overlayScene,
      playerPos,
    } = params;

    // Guarantee all offscreen RTs and uResolution uniforms match the exact WebGL drawing buffer
    // dimensions (critical on DPR != 1 displays so half/quarter-res targets never offset or clip).
    renderer.getDrawingBufferSize(this.drawSize);
    if (
      this.drawSize.x > 0 &&
      this.drawSize.y > 0 &&
      (this.compositeRT.width !== this.drawSize.x || this.compositeRT.height !== this.drawSize.y)
    ) {
      this.setSize(renderer);
    } else if (this.drawSize.x > 0 && this.drawSize.y > 0) {
      (this.blackSeedMaterial.uniforms.uResolution.value as THREE.Vector2).copy(this.drawSize);
      (this.whiteBrightMaterial.uniforms.uResolution.value as THREE.Vector2).copy(this.drawSize);
      (this.compositeMaterial.uniforms.uResolution.value as THREE.Vector2).copy(this.drawSize);
      (this.finalMaterial.uniforms.uResolution.value as THREE.Vector2).copy(this.drawSize);
    }

    if (!this.isSceneCacheCurrent(worldScene, groundObject, waterObject, characterObjects)) {
      this.rebuildSceneCache(worldScene, groundObject, waterObject, characterObjects);
    }

    const prevTarget = renderer.getRenderTarget();
    renderer.getClearColor(this.clearColorScratch);
    const prevAlpha = renderer.getClearAlpha();
    const prevOverride = worldScene.overrideMaterial;
    const prevBackground = worldScene.background;

    const prevGroundVisible = groundObject ? groundObject.visible : false;
    const prevWaterVisible = waterObject ? waterObject.visible : false;
    this.prevCharVisible.length = characterObjects.length;
    for (let i = 0; i < characterObjects.length; i++) {
      this.prevCharVisible[i] = characterObjects[i].visible;
    }

    worldCamera.updateMatrixWorld(true);
    this.updateGridLockOffsets(renderer, worldCamera, playerPos, playerObject ? playerObject.position.y : 0);

    worldScene.background = null;
    renderer.shadowMap.autoUpdate = false;

    // ------------------------------------------------------------------
    // 1. WORLD SOLIDS (+ translucent canopy) -> worldRT
    //    Updates directional shadow map once per frame.
    // ------------------------------------------------------------------
    if (groundObject) groundObject.visible = false;
    if (waterObject) waterObject.visible = false;
    for (let i = 0; i < characterObjects.length; i++) characterObjects[i].visible = false;

    renderer.shadowMap.needsUpdate = true;
    renderer.setRenderTarget(this.worldRT);
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, true, true);
    renderer.render(worldScene, worldCamera);
    renderer.shadowMap.needsUpdate = false;

    // ------------------------------------------------------------------
    // 2. WORLD SOLID MASK -> worldMaskRT (skipping see-through canopy)
    // ------------------------------------------------------------------
    this.collectActiveSkipDepthMeshes();
    for (let i = 0; i < this.activeSkipDepthMeshes.length; i++) {
      this.activeSkipDepthMeshes[i].visible = false;
    }

    worldScene.overrideMaterial = this.worldSolidMaskMaterial;
    renderer.setRenderTarget(this.worldMaskRT);
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, true, true);
    renderer.render(worldScene, worldCamera);
    worldScene.overrideMaterial = prevOverride;

    for (let i = 0; i < this.activeSkipDepthMeshes.length; i++) {
      this.activeSkipDepthMeshes[i].visible = true;
    }

    // ------------------------------------------------------------------
    // 3A. SMOOTH DARK FLOOR -> groundRT (receives exact texel-snapped PCF shadows!)
    // ------------------------------------------------------------------
    renderer.setRenderTarget(this.groundRT);
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, true, true);
    if (groundObject && prevGroundVisible) {
      groundObject.visible = true;
      this.hideList(this.cachedWorldTopRoots);
      renderer.render(worldScene, worldCamera);
      this.restoreHidden();
      groundObject.visible = false;
    }

    // ------------------------------------------------------------------
    // 3B. WATER SURFACE -> waterBaseRT
    // ------------------------------------------------------------------
    renderer.setRenderTarget(this.waterBaseRT);
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, true, true);
    if (waterObject && prevWaterVisible) {
      waterObject.visible = true;
      this.hideList(this.cachedWorldTopRoots);
      renderer.render(worldScene, worldCamera);
      this.restoreHidden();
      waterObject.visible = false;
    }

    // ------------------------------------------------------------------
    // 4. DEPTH-OCCLUDED 2x-FINE CHARACTERS -> charRT & charMaskRT
    //    Opaque world blockers write depth only (preserving skipDepthPrepass).
    // ------------------------------------------------------------------
    // 4a. Lit character RGB + alpha into charRT.
    renderer.setRenderTarget(this.charRT);
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, true, true);

    for (let i = 0; i < this.activeSkipDepthMeshes.length; i++) {
      this.activeSkipDepthMeshes[i].visible = false;
    }
    worldScene.overrideMaterial = this.depthOnlyMaterial;
    renderer.render(worldScene, worldCamera);
    worldScene.overrideMaterial = prevOverride;
    for (let i = 0; i < this.activeSkipDepthMeshes.length; i++) {
      this.activeSkipDepthMeshes[i].visible = true;
    }

    for (let i = 0; i < characterObjects.length; i++) {
      characterObjects[i].visible = this.prevCharVisible[i];
    }
    this.hideList(this.cachedNonCharRoots);
    renderer.render(worldScene, worldCamera);
    this.restoreHidden();

    // 4b. Solid character silhouette mask into charMaskRT (Player G=1.0, Enemies/NPCs G=0.5).
    for (let i = 0; i < characterObjects.length; i++) characterObjects[i].visible = false;
    renderer.setRenderTarget(this.charMaskRT);
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, true, true);

    for (let i = 0; i < this.activeSkipDepthMeshes.length; i++) {
      this.activeSkipDepthMeshes[i].visible = false;
    }
    worldScene.overrideMaterial = this.depthOnlyMaterial;
    renderer.render(worldScene, worldCamera);
    worldScene.overrideMaterial = prevOverride;
    for (let i = 0; i < this.activeSkipDepthMeshes.length; i++) {
      this.activeSkipDepthMeshes[i].visible = true;
    }

    for (let i = 0; i < characterObjects.length; i++) {
      characterObjects[i].visible = this.prevCharVisible[i];
    }
    this.hideList(this.cachedNonCharRoots);
    this.hideTransparentInRoots(characterObjects);

    const playerRoot = playerObject ?? characterObjects[0] ?? null;
    this.npcRoots.length = 0;
    for (let i = 0; i < characterObjects.length; i++) {
      const obj = characterObjects[i];
      if (obj !== playerRoot) this.npcRoots.push(obj);
    }

    // Draw player mask (R=1.0, G=1.0) first, then depth-tested enemies/NPCs (R=1.0, G=0.5).
    if (playerRoot && playerRoot.visible) {
      this.npcVis.length = this.npcRoots.length;
      for (let i = 0; i < this.npcRoots.length; i++) {
        this.npcVis[i] = this.npcRoots[i].visible;
        this.npcRoots[i].visible = false;
      }
      worldScene.overrideMaterial = this.playerCharMaskMaterial;
      renderer.render(worldScene, worldCamera);
      for (let i = 0; i < this.npcRoots.length; i++) {
        this.npcRoots[i].visible = this.npcVis[i];
      }
    }
    if (this.npcRoots.length > 0) {
      const pVis = playerRoot ? playerRoot.visible : false;
      if (playerRoot) playerRoot.visible = false;
      worldScene.overrideMaterial = this.npcCharMaskMaterial;
      renderer.render(worldScene, worldCamera);
      if (playerRoot) playerRoot.visible = pVis;
    }

    worldScene.overrideMaterial = prevOverride;
    for (let i = 0; i < this.hiddenTransChar.length; i++) {
      this.hiddenTransChar[i].visible = true;
    }
    this.hiddenTransChar.length = 0;
    this.restoreHidden();

    // ------------------------------------------------------------------
    // 5. QUARTER-RES GAUSSIAN BLACK BLOOM DARK HALO (blackBloomA/B)
    // ------------------------------------------------------------------
    renderer.setRenderTarget(this.blackBloomA);
    renderer.setClearColor(0x000000, 1);
    renderer.clear(true, false, false);
    renderer.render(this.blackSeedScene, this.postCamera);

    this.blurMaterial.uniforms.uRadius.value = this.config.blackBloomRadius;
    this.blurMaterial.uniforms.uInputTex.value = this.blackBloomA.texture;
    (this.blurMaterial.uniforms.uDirection.value as THREE.Vector2).set(1, 0);
    renderer.setRenderTarget(this.blackBloomB);
    renderer.clear(true, false, false);
    renderer.render(this.blurScene, this.postCamera);

    this.blurMaterial.uniforms.uInputTex.value = this.blackBloomB.texture;
    (this.blurMaterial.uniforms.uDirection.value as THREE.Vector2).set(0, 1);
    renderer.setRenderTarget(this.blackBloomA);
    renderer.clear(true, false, false);
    renderer.render(this.blurScene, this.postCamera);

    // ------------------------------------------------------------------
    // 6. TYPOGRAPHIC GRASS & FLOWERS -> grassRT (depth-tested against world & chars)
    // ------------------------------------------------------------------
    renderer.setRenderTarget(this.grassRT);
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, true, true);
    if (grassScene) {
      for (let i = 0; i < this.activeSkipDepthMeshes.length; i++) {
        this.activeSkipDepthMeshes[i].visible = false;
      }
      worldScene.overrideMaterial = this.depthOnlyMaterial;
      renderer.render(worldScene, worldCamera);
      worldScene.overrideMaterial = prevOverride;
      for (let i = 0; i < this.activeSkipDepthMeshes.length; i++) {
        this.activeSkipDepthMeshes[i].visible = true;
      }
      renderer.render(grassScene, worldCamera);
    }

    // ------------------------------------------------------------------
    // 6B. TYPOGRAPHIC \ | / SPIRE CANOPY -> canopyRT (Level 1 only; skipped on Level 2)
    // ------------------------------------------------------------------
    let hasCanopy = false;
    if (canopyScene) {
      for (let i = 0; i < canopyScene.children.length; i++) {
        const ch = canopyScene.children[i];
        if (!ch.visible) continue;
        if ((ch as THREE.Mesh).isMesh || ch.children.length > 0) {
          hasCanopy = true;
          break;
        }
      }
    }
    this.compositeMaterial.uniforms.uHasCanopy.value = hasCanopy ? 1.0 : 0.0;
    if (hasCanopy && canopyScene) {
      renderer.setRenderTarget(this.canopyRT);
      renderer.setClearColor(0x000000, 0);
      renderer.clear(true, true, true);
      if (groundObject && prevGroundVisible) groundObject.visible = true;
      for (let i = 0; i < this.activeSkipDepthMeshes.length; i++) {
        this.activeSkipDepthMeshes[i].visible = false;
      }
      worldScene.overrideMaterial = this.depthOnlyMaterial;
      renderer.render(worldScene, worldCamera);
      worldScene.overrideMaterial = prevOverride;
      for (let i = 0; i < this.activeSkipDepthMeshes.length; i++) {
        this.activeSkipDepthMeshes[i].visible = true;
      }
      if (groundObject) groundObject.visible = false;
      renderer.render(canopyScene, worldCamera);
    }

    // ------------------------------------------------------------------
    // 7. HALF-RES SMOOTH DRIFTING FOG -> atmoRT (depth-tested against world solids)
    // ------------------------------------------------------------------
    renderer.setRenderTarget(this.atmoRT);
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, true, true);
    if (atmoScene) {
      for (let i = 0; i < characterObjects.length; i++) characterObjects[i].visible = false;
      for (let i = 0; i < this.activeSkipDepthMeshes.length; i++) {
        this.activeSkipDepthMeshes[i].visible = false;
      }
      worldScene.overrideMaterial = this.depthOnlyMaterial;
      renderer.render(worldScene, worldCamera);
      worldScene.overrideMaterial = prevOverride;
      for (let i = 0; i < this.activeSkipDepthMeshes.length; i++) {
        this.activeSkipDepthMeshes[i].visible = true;
      }
      for (let i = 0; i < characterObjects.length; i++) {
        characterObjects[i].visible = this.prevCharVisible[i];
      }
      renderer.render(atmoScene, worldCamera);
    }

    // ------------------------------------------------------------------
    // 8. MULTI-TIER V2.2 COMPOSITE -> compositeRT
    // ------------------------------------------------------------------
    renderer.setRenderTarget(this.compositeRT);
    renderer.setClearColor(0x000000, 1);
    renderer.clear(true, true, true);
    renderer.render(this.compositeScene, this.postCamera);

    // 8B. Weather particles (Level 1 rain/spores, Level 2 sunset petals) + Editor overlay
    //     depth-tested against opaque world blockers (skipping see-through canopy).
    if (weatherScene || overlayScene) {
      renderer.clearDepth();
      for (let i = 0; i < this.activeSkipDepthMeshes.length; i++) {
        this.activeSkipDepthMeshes[i].visible = false;
      }
      worldScene.overrideMaterial = this.depthOnlyMaterial;
      renderer.render(worldScene, worldCamera);
      worldScene.overrideMaterial = prevOverride;
      for (let i = 0; i < this.activeSkipDepthMeshes.length; i++) {
        this.activeSkipDepthMeshes[i].visible = true;
      }

      if (weatherScene) renderer.render(weatherScene, worldCamera);
      if (overlayScene) renderer.render(overlayScene, worldCamera);
    }

    // Restore scene visibility & state cleanly before bloom passes.
    this.activeSkipDepthMeshes.length = 0;
    if (groundObject) groundObject.visible = prevGroundVisible;
    if (waterObject) waterObject.visible = prevWaterVisible;
    for (let i = 0; i < characterObjects.length; i++) {
      characterObjects[i].visible = this.prevCharVisible[i];
    }
    worldScene.overrideMaterial = prevOverride;
    worldScene.background = prevBackground;

    // ------------------------------------------------------------------
    // 9. QUARTER-RES OPTICAL WHITE BLOOM (whiteBloomA/B) -> FINAL SCREEN OUTPUT
    // ------------------------------------------------------------------
    renderer.setRenderTarget(this.whiteBloomA);
    renderer.setClearColor(0x000000, 1);
    renderer.clear(true, false, false);
    renderer.render(this.whiteBrightScene, this.postCamera);

    this.blurMaterial.uniforms.uRadius.value = 1.65;
    this.blurMaterial.uniforms.uInputTex.value = this.whiteBloomA.texture;
    (this.blurMaterial.uniforms.uDirection.value as THREE.Vector2).set(1, 0);
    renderer.setRenderTarget(this.whiteBloomB);
    renderer.clear(true, false, false);
    renderer.render(this.blurScene, this.postCamera);

    this.blurMaterial.uniforms.uInputTex.value = this.whiteBloomB.texture;
    (this.blurMaterial.uniforms.uDirection.value as THREE.Vector2).set(0, 1);
    renderer.setRenderTarget(this.whiteBloomA);
    renderer.clear(true, false, false);
    renderer.render(this.blurScene, this.postCamera);

    renderer.setRenderTarget(null);
    renderer.setClearColor(this.clearColorScratch, prevAlpha);
    renderer.clear(true, true, true);
    renderer.render(this.finalScene, this.postCamera);

    if (prevTarget !== null) renderer.setRenderTarget(prevTarget);
  }

  public dispose(): void {
    this.groundRT.dispose();
    this.waterBaseRT.dispose();
    this.worldRT.dispose();
    this.worldMaskRT.dispose();
    this.charRT.dispose();
    this.charMaskRT.dispose();
    this.grassRT.dispose();
    this.canopyRT.dispose();
    this.atmoRT.dispose();
    this.compositeRT.dispose();
    this.blackBloomA.dispose();
    this.blackBloomB.dispose();
    this.whiteBloomA.dispose();
    this.whiteBloomB.dispose();

    this.blackSeedMaterial.dispose();
    this.blurMaterial.dispose();
    this.compositeMaterial.dispose();
    this.whiteBrightMaterial.dispose();
    this.finalMaterial.dispose();
    this.fullscreenGeometry.dispose();
    this.depthOnlyMaterial.dispose();
    this.worldSolidMaskMaterial.dispose();
    this.playerCharMaskMaterial.dispose();
    this.npcCharMaskMaterial.dispose();
  }
}
