import * as THREE from 'three';
import { V2_RENDER_DEFAULTS, type V2RenderConfig } from './V2RenderConfig';

export type ProceduralNormalKind = 'stone' | 'rock' | 'bark' | 'armor';

export interface ProceduralNormalMaps {
  stone: THREE.CanvasTexture;
  rock: THREE.CanvasTexture;
  bark: THREE.CanvasTexture;
  armor: THREE.CanvasTexture;
}

export interface V2SurfaceUniforms {
  uPlayerPos: { value: THREE.Vector3 };
  uPlayerViewPos: { value: THREE.Vector3 };
  uPlayerAuraRadius: { value: number };
  uPlayerAuraIntensity: { value: number };
  uLocalShadowLift: { value: number };
  uOuterEdgeDarkening: { value: number };
  uNormalBumpStrength: { value: number };
  uSilverTreeContour: { value: number };
  uKeyLightDir: { value: THREE.Vector3 };
  uOverallLightColor: { value: THREE.Color };
  uAmbientTintColor: { value: THREE.Color };
}

export interface V2SurfacePatchOptions {
  normalKind?: ProceduralNormalKind | null;
  normalScale?: number;
  isCharacter?: boolean;
  isTreeCanopy?: boolean;
}

type PatchableMaterial = THREE.MeshStandardMaterial | THREE.MeshPhongMaterial;

let cachedNormals: ProceduralNormalMaps | null = null;
let currentBumpStrength = V2_RENDER_DEFAULTS.normalBumpStrength;
const trackedMaterials = new Set<PatchableMaterial>();

const defaultKeyRad = (V2_RENDER_DEFAULTS.keyLightAngle * Math.PI) / 180;

/** Shared V2.2 uniform bank bound into every patched world & character material. */
export const V2_SURFACE_UNIFORMS: V2SurfaceUniforms = {
  uPlayerPos: { value: new THREE.Vector3(0, 0, 0) },
  uPlayerViewPos: { value: new THREE.Vector3(0, 0, -10) },
  uPlayerAuraRadius: { value: V2_RENDER_DEFAULTS.playerAuraRadius },
  uPlayerAuraIntensity: { value: V2_RENDER_DEFAULTS.playerAuraIntensity },
  uLocalShadowLift: { value: V2_RENDER_DEFAULTS.localShadowLift },
  uOuterEdgeDarkening: { value: V2_RENDER_DEFAULTS.outerEdgeDarkening },
  uNormalBumpStrength: { value: V2_RENDER_DEFAULTS.normalBumpStrength },
  uSilverTreeContour: { value: V2_RENDER_DEFAULTS.silverTreeContour },
  uKeyLightDir: {
    value: new THREE.Vector3(
      Math.sin(defaultKeyRad) * 17.5,
      14.5,
      Math.cos(defaultKeyRad) * 17.5,
    ).normalize(),
  },
  uOverallLightColor: { value: new THREE.Color(V2_RENDER_DEFAULTS.overallLightColor) },
  uAmbientTintColor: { value: new THREE.Color(V2_RENDER_DEFAULTS.ambientTintColor) },
};

// --- Tileable value noise & FBM for mipmapped procedural normal maps --------

function hash2(ix: number, iy: number): number {
  const n = Math.sin(ix * 127.1 + iy * 311.7) * 43758.5453123;
  return n - Math.floor(n);
}

function tileNoise(x: number, y: number, period: number): number {
  const px = ((x % period) + period) % period;
  const py = ((y % period) + period) % period;
  const ix = Math.floor(px);
  const iy = Math.floor(py);
  const fx = px - ix;
  const fy = py - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const ix1 = (ix + 1) % period;
  const iy1 = (iy + 1) % period;
  const a = hash2(ix, iy);
  const b = hash2(ix1, iy);
  const c = hash2(ix, iy1);
  const d = hash2(ix1, iy1);
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

function tileFbm(u: number, v: number, baseFreq: number): number {
  let val = 0;
  let amp = 0.5;
  let freq = baseFreq;
  for (let o = 0; o < 4; o++) {
    val += amp * tileNoise(u * freq, v * freq, freq);
    freq *= 2;
    amp *= 0.5;
  }
  return val;
}

function createMipmappedNormalMap(
  size: number,
  heightFn: (u: number, v: number) => number,
  bumpScale: number,
  maxAniso: number,
): THREE.CanvasTexture {
  const hField = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      hField[y * size + x] = heightFn(x / size, y / size);
    }
  }

  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Failed to acquire 2D context for procedural normal map');
  }

  const img = ctx.createImageData(size, size);
  const data = img.data;

  for (let y = 0; y < size; y++) {
    const ym = (y - 1 + size) % size;
    const yp = (y + 1) % size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;

      const dx = (hField[y * size + xm] - hField[y * size + xp]) * bumpScale;
      const dy = (hField[ym * size + x] - hField[yp * size + x]) * bumpScale;
      const dz = 1.0;
      const invLen = 1.0 / Math.hypot(dx, dy, dz);

      const idx = (y * size + x) * 4;
      data[idx + 0] = Math.round((dx * invLen * 0.5 + 0.5) * 255);
      data[idx + 1] = Math.round((dy * invLen * 0.5 + 0.5) * 255);
      data[idx + 2] = Math.round((dz * invLen * 0.5 + 0.5) * 255);
      data[idx + 3] = 255;
    }
  }

  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = Math.min(8, maxAniso || 4);
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function buildProceduralNormalMaps(maxAniso: number): ProceduralNormalMaps {
  // 1. Weathered gothic stone masonry
  const stone = createMipmappedNormalMap(
    256,
    (u, v) => {
      const row = Math.floor(v * 8);
      const shift = (row % 2) * 0.5;
      const bu = (u * 4 + shift) % 1.0;
      const bv = (v * 8) % 1.0;
      const seam = Math.min(1, Math.min(Math.min(bu, 1 - bu) * 13, Math.min(bv, 1 - bv) * 11));
      const rough = tileFbm(u, v, 8);
      const crack = Math.abs(tileFbm(u + 0.31, v + 0.17, 10) - 0.5);
      const fissure = crack < 0.042 ? crack / 0.042 : 1.0;
      return seam * (0.64 + 0.36 * rough) * (0.58 + 0.42 * fissure);
    },
    5.5,
    maxAniso,
  );
  stone.repeat.set(2, 2);

  // 2. River rock facets
  const rock = createMipmappedNormalMap(
    256,
    (u, v) => {
      const r1 = 1.0 - Math.abs(tileFbm(u, v, 6) * 2.0 - 1.0);
      const r2 = 1.0 - Math.abs(tileFbm(u + 0.41, v + 0.27, 10) * 2.0 - 1.0);
      return r1 * 0.68 + r2 * 0.32;
    },
    5.8,
    maxAniso,
  );

  // 3. Ancient gnarled bark
  const bark = createMipmappedNormalMap(
    256,
    (u, v) => {
      const warp = tileFbm(u, v, 4) * 0.14;
      const groove = Math.sin((u + warp) * Math.PI * 22) * 0.5 + 0.5;
      const grain = tileFbm(u * 2, v * 0.5, 8);
      return groove * 0.68 + grain * 0.32;
    },
    6.0,
    maxAniso,
  );
  bark.repeat.set(2, 2);

  // 4. Smoothly brushed knight armor (filtered gently to avoid pixel strobing during stride)
  const armor = createMipmappedNormalMap(
    256,
    (u, v) => {
      const dent = tileFbm(u, v, 5);
      const brush = tileFbm(u * 0.5, v * 3.0, 8);
      const bevel = Math.min(1, Math.sin(v * Math.PI * 4) * 0.22 + 0.78);
      return dent * 0.55 + brush * 0.25 + bevel * 0.2;
    },
    3.2,
    maxAniso,
  );

  return { stone, rock, bark, armor };
}

/** Generate once (or update anisotropy) and return the cached procedural normal maps. */
export function initProceduralNormals(maxAniso = 4): ProceduralNormalMaps {
  if (!cachedNormals) {
    cachedNormals = buildProceduralNormalMaps(maxAniso);
  } else {
    const clamped = Math.min(8, maxAniso || 4);
    cachedNormals.stone.anisotropy = clamped;
    cachedNormals.rock.anisotropy = clamped;
    cachedNormals.bark.anisotropy = clamped;
    cachedNormals.armor.anisotropy = clamped;
  }
  return cachedNormals;
}

/** Lazily fetch the shared cached procedural normal maps. */
export function getProceduralNormals(): ProceduralNormalMaps {
  if (!cachedNormals) {
    cachedNormals = buildProceduralNormalMaps(4);
  }
  return cachedNormals;
}

/** Dispose the cached procedural normal map textures and clear tracked materials. */
export function disposeProceduralNormals(): void {
  if (cachedNormals) {
    cachedNormals.stone.dispose();
    cachedNormals.rock.dispose();
    cachedNormals.bark.dispose();
    cachedNormals.armor.dispose();
    cachedNormals = null;
  }
  trackedMaterials.clear();
}

/** Remove materials belonging to a disposed model subtree from the live bump-scale tracker. */
export function untrackV2Materials(object: THREE.Object3D): void {
  object.traverse((node) => {
    if (!(node instanceof THREE.Mesh)) return;
    const mats = Array.isArray(node.material) ? node.material : [node.material];
    for (const mat of mats) {
      if (mat instanceof THREE.MeshStandardMaterial || mat instanceof THREE.MeshPhongMaterial) {
        trackedMaterials.delete(mat);
      }
    }
  });
}

/** Update shared V2.2 surface uniforms and normal bump scales from the active render config. */
export function syncV2SurfaceConfig(config: Readonly<V2RenderConfig>): void {
  V2_SURFACE_UNIFORMS.uPlayerAuraRadius.value = config.playerAuraRadius;
  V2_SURFACE_UNIFORMS.uPlayerAuraIntensity.value = config.playerAuraIntensity;
  V2_SURFACE_UNIFORMS.uLocalShadowLift.value = config.localShadowLift;
  V2_SURFACE_UNIFORMS.uOuterEdgeDarkening.value = config.outerEdgeDarkening;
  V2_SURFACE_UNIFORMS.uNormalBumpStrength.value = config.normalBumpStrength;
  V2_SURFACE_UNIFORMS.uSilverTreeContour.value = config.silverTreeContour;

  currentBumpStrength = config.normalBumpStrength;
  const scaleMul = currentBumpStrength / 1.95;
  for (const mat of trackedMaterials) {
    const base = (mat.userData.baseNormalScale as number | undefined) ?? 1.5;
    const s = base * scaleMul;
    mat.normalScale.set(s, s);
  }
}

/** Sync directional / ambient light colors and normalized key-light direction into surface shaders. */
export function syncV2SurfaceLighting(
  overall: THREE.Color,
  ambient: THREE.Color,
  keyDir?: THREE.Vector3,
): void {
  V2_SURFACE_UNIFORMS.uOverallLightColor.value.copy(overall);
  V2_SURFACE_UNIFORMS.uAmbientTintColor.value.copy(ambient);
  if (keyDir) {
    V2_SURFACE_UNIFORMS.uKeyLightDir.value.copy(keyDir).normalize();
  }
}

const playerViewScratch = new THREE.Vector3();

/** Update the decoupled player aura world + view-space positions each frame. */
export function syncV2SurfacePlayer(
  playerPos: THREE.Vector2,
  camera: THREE.Camera,
  playerY = 0,
): void {
  const wx = playerPos.x;
  const wz = -playerPos.y;
  V2_SURFACE_UNIFORMS.uPlayerPos.value.set(wx, playerY, wz);
  playerViewScratch.set(wx, playerY + 1.0, wz).applyMatrix4(camera.matrixWorldInverse);
  V2_SURFACE_UNIFORMS.uPlayerViewPos.value.copy(playerViewScratch);
}

/**
 * Attach a cached procedural normal map and the V2.2 `onBeforeCompile` shader patch
 * (outer-edge darkening with 0.22 sky-bounce backside fill floor, decoupled player
 * local aura, character Fresnel rim, and optional silver-moonlight tree canopy contour).
 */
export function applyV2SurfacePatch(
  mat: PatchableMaterial,
  opts: V2SurfacePatchOptions = {},
): void {
  if (mat.userData.v2Patched === true) return;

  const isCharacter = opts.isCharacter === true;
  const isTreeCanopy = opts.isTreeCanopy === true;
  const normalKind = opts.normalKind ?? null;
  const baseNormalScale = opts.normalScale ?? (isCharacter ? 1.05 : 1.85);

  if (normalKind !== null) {
    const maps = getProceduralNormals();
    mat.normalMap = maps[normalKind];
    const scaled = baseNormalScale * (currentBumpStrength / 1.95);
    mat.normalScale.set(scaled, scaled);
    mat.userData.baseNormalScale = baseNormalScale;
    trackedMaterials.add(mat);
  }

  mat.userData.v2Patched = true;

  const isCharU = { value: isCharacter ? 1.0 : 0.0 };
  const isCanopyU = { value: isTreeCanopy ? 1.0 : 0.0 };
  const cacheTag = `v22-${mat.type}-${isCharacter ? 'char' : isTreeCanopy ? 'canopy' : 'world'}-${normalKind ?? 'none'}`;

  mat.customProgramCacheKey = () => cacheTag;
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uPlayerPos = V2_SURFACE_UNIFORMS.uPlayerPos;
    shader.uniforms.uPlayerViewPos = V2_SURFACE_UNIFORMS.uPlayerViewPos;
    shader.uniforms.uPlayerAuraRadius = V2_SURFACE_UNIFORMS.uPlayerAuraRadius;
    shader.uniforms.uPlayerAuraIntensity = V2_SURFACE_UNIFORMS.uPlayerAuraIntensity;
    shader.uniforms.uLocalShadowLift = V2_SURFACE_UNIFORMS.uLocalShadowLift;
    shader.uniforms.uOuterEdgeDarkening = V2_SURFACE_UNIFORMS.uOuterEdgeDarkening;
    shader.uniforms.uSilverTreeContour = V2_SURFACE_UNIFORMS.uSilverTreeContour;
    shader.uniforms.uKeyLightDir = V2_SURFACE_UNIFORMS.uKeyLightDir;
    shader.uniforms.uOverallLightColor = V2_SURFACE_UNIFORMS.uOverallLightColor;
    shader.uniforms.uAmbientTintColor = V2_SURFACE_UNIFORMS.uAmbientTintColor;
    shader.uniforms.uIsCharacter = isCharU;
    shader.uniforms.uIsTreeCanopy = isCanopyU;

    shader.vertexShader = shader.vertexShader.replace(
      '#include <common>',
      `#include <common>
      varying vec3 vV22WorldPos;`,
    );
    shader.vertexShader = shader.vertexShader.replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>
      vec4 v22InstPos = vec4(transformed, 1.0);
      #ifdef USE_INSTANCING
        v22InstPos = instanceMatrix * v22InstPos;
      #endif
      vV22WorldPos = (modelMatrix * v22InstPos).xyz;`,
    );

    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <common>',
      `#include <common>
      varying vec3 vV22WorldPos;
      uniform vec3 uPlayerPos;
      uniform vec3 uPlayerViewPos;
      uniform float uPlayerAuraRadius;
      uniform float uPlayerAuraIntensity;
      uniform float uLocalShadowLift;
      uniform float uOuterEdgeDarkening;
      uniform float uSilverTreeContour;
      uniform vec3 uKeyLightDir;
      uniform vec3 uOverallLightColor;
      uniform vec3 uAmbientTintColor;
      uniform float uIsCharacter;
      uniform float uIsTreeCanopy;`,
    );

    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <opaque_fragment>',
      `vec3 v22View = geometryViewDir;
      // Blend geometric and normal-mapped normals on world solids; use smooth geometric normal
      // on characters so Fresnel rims never strobe during walk/attack animations.
      vec3 v22EdgeNorm = normalize(mix(nonPerturbedNormal, normal, uIsCharacter > 0.5 ? 0.0 : 0.35));
      float v22GeoNdotV = clamp(abs(dot(v22EdgeNorm, v22View)), 0.0, 1.0);

      if (uIsCharacter < 0.5) {
        // Outer Edge Cavity Darkening with readable backside fill floor (~0.28 on Level 1, 0.22 on Level 2).
        float edgeProfile = smoothstep(0.03, 0.58, v22GeoNdotV);
        float edgeMask = mix(
          1.0,
          pow(edgeProfile, max(0.35, uOuterEdgeDarkening * 0.85)),
          clamp(uOuterEdgeDarkening * 0.55, 0.0, 0.88)
        );
        float edgeFloor = mix(0.28, 0.22, smoothstep(1.3, 1.9, uOuterEdgeDarkening));
        edgeMask = max(edgeFloor, edgeMask);

        // Subtle moonlit sky-bounce lift on shadowed backsides (sculpted by normal map).
        float normalUp = clamp(normal.y * 0.5 + 0.5, 0.0, 1.0);
        vec3 backBounce = diffuseColor.rgb
          * (uAmbientTintColor * 0.62 + vec3(0.055, 0.072, 0.095))
          * (0.48 + 0.52 * normalUp);

        // Decoupled Player Local Aura (castShadow = false): lifts small shadow pockets near the player.
        vec3 toPlayerW = (uPlayerPos + vec3(0.0, 1.0, 0.0)) - vV22WorldPos;
        float distP = length(toPlayerW);
        float atten = 1.0 - smoothstep(0.35, max(1.2, uPlayerAuraRadius), distP);
        atten *= atten;

        vec3 pDiffV = uPlayerViewPos + vViewPosition;
        vec3 pDirView = pDiffV / max(length(pDiffV), 0.0001);
        float pNdotL = max(dot(normalize(normal), pDirView), 0.0);
        vec3 hSum = pDirView + v22View;
        vec3 halfVec = hSum / max(length(hSum), 0.0001);
        float pSpec = pow(max(dot(normalize(normal), halfVec), 0.0), 18.0);

        vec3 auraTint = mix(vec3(1.0), uOverallLightColor, 0.65);
        vec3 localLight = diffuseColor.rgb * auraTint * (pNdotL * uPlayerAuraIntensity * 0.90 + uLocalShadowLift * 0.34) * atten;
        localLight += auraTint * pSpec * uPlayerAuraIntensity * 0.40 * atten;

        outgoingLight = (outgoingLight + backBounce + localLight) * edgeMask;

        // Typographic silver-moonlight contour rim for pine & oak canopies.
        if (uIsTreeCanopy > 0.5) {
          vec3 keyDirView = normalize((viewMatrix * vec4(uKeyLightDir, 0.0)).xyz);
          float cNdotL = max(dot(normalize(normal), keyDirView), 0.0);
          float cRim = pow(1.0 - v22GeoNdotV, 1.55);
          float silverEdge = smoothstep(0.30, 0.80, cNdotL) * (0.48 + 0.98 * cRim) * uSilverTreeContour;
          outgoingLight += uOverallLightColor * 1.08 * silverEdge * 0.85;
        }
      } else {
        // Glossy dark-steel Fresnel rim tinted by overall scene light + gentle backside fill.
        float fresnel = pow(1.0 - v22GeoNdotV, 2.2);
        vec3 rimTint = mix(vec3(0.92, 0.96, 1.0), uOverallLightColor, 0.52);
        float normalUp = clamp(normal.y * 0.5 + 0.5, 0.0, 1.0);
        vec3 charBackBounce = diffuseColor.rgb * (uAmbientTintColor * 0.32 + vec3(0.025, 0.032, 0.044)) * (0.5 + 0.5 * normalUp);
        outgoingLight += charBackBounce + rimTint * fresnel * 0.76;
      }
      #include <opaque_fragment>`,
    );
  };

  mat.needsUpdate = true;
}
