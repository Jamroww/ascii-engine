import * as THREE from 'three';
import type { FrameContext, IRenderLayer } from '../core/types';
import type { TerrainGrid } from '../core/TerrainGrid';
import { createTreeWiltedModel } from './Nature';
import { disposeModelTree, setCastShadow } from './modelUtils';
import { applyV2SurfacePatch, untrackV2Materials } from './ProceduralNormals';
import { V2_RENDER_DEFAULTS, type V2RenderConfig } from './V2RenderConfig';

export type TreeKind = 'pine' | 'oak' | 'wilted';

export interface TreeCell {
  x: number;
  y: number;
  char: string;
  r: number;
  g: number;
  b: number;
  swayWeight: number; // 0 for trunk/roots, 0.2..1.0 for canopy
}

export interface TreeAsset {
  kind: TreeKind;
  width: number;
  height: number;
  cells: TreeCell[];
  trunkRadius: number;
}

export interface TreePlacement {
  kind: TreeKind;
  worldX: number; // Center base X
  worldY: number; // Base Y (gameplay North-South = -worldZ)
  scale?: number;
  /** Seated vertical world elevation (defaults to 0 on flat terrains). */
  elevation?: number;
}

function buildTreeAsset(kind: TreeKind, rows: string[], trunkHeight: number): TreeAsset {
  const height = rows.length;
  const width = rows[0].length;
  const cells: TreeCell[] = [];

  for (let r = 0; r < height; r++) {
    const line = rows[r];
    const y = height - 1 - r;
    const heightNorm = y / Math.max(height - 1, 1);

    for (let x = 0; x < line.length; x++) {
      const char = line[x];
      if (char === ' ') continue;

      const isTrunk = y < trunkHeight;
      const distFromCenter = Math.abs(x - (width - 1) / 2) / (width / 2);

      const bodyShade = 0.58 + heightNorm * 0.5;
      const rim = Math.max(heightNorm * heightNorm, distFromCenter * 0.85);

      let cr: number;
      let cg: number;
      let cb: number;

      if (kind === 'wilted') {
        cr = 0.32 * bodyShade + rim * 0.18;
        cg = 0.34 * bodyShade + rim * 0.2;
        cb = 0.36 * bodyShade + rim * 0.24;
      } else if (isTrunk) {
        const barkShade = 0.55 + (1.0 - distFromCenter) * 0.35;
        cr = 0.44 * barkShade + rim * 0.12;
        cg = 0.18 * barkShade + rim * 0.06;
        cb = 0.1 * barkShade + rim * 0.03;
      } else if (kind === 'pine') {
        cr = 0.22 * bodyShade + rim * 0.28;
        cg = 0.32 * bodyShade + rim * 0.16;
        cb = 0.24 * bodyShade + rim * 0.1;
      } else {
        const isMoss = char === ':' || char === ',' || char === ';';
        cr = (isMoss ? 0.32 : 0.24) * bodyShade + rim * 0.3;
        cg = (isMoss ? 0.32 : 0.28) * bodyShade + rim * 0.14;
        cb = (isMoss ? 0.2 : 0.18) * bodyShade + rim * 0.08;
      }

      const swayWeight = isTrunk
        ? 0.0
        : Math.max(0.15, (y - trunkHeight + 1) / (height - trunkHeight));
      cells.push({ x, y, char, r: cr, g: cg, b: cb, swayWeight });
    }
  }

  return {
    kind,
    width,
    height,
    cells,
    trunkRadius: kind === 'oak' ? 0.95 : 0.65,
  };
}

export function createAncientPine(): TreeAsset {
  return buildTreeAsset(
    'pine',
    [
      '       ^       ',
      '      /^\\      ',
      '     /#*#\\     ',
      '    /##%##\\    ',
      '     /#@#\\     ',
      '   /##%*%##\\   ',
      '  /##%@#@%##\\  ',
      '    /##%##\\    ',
      '  /##%@*@%##\\  ',
      ' /##%@###@%##\\ ',
      '/##%@##%##@%##\\',
      '  /##%@#@%##\\  ',
      ' /##%@###@%##\\ ',
      '   ~~~|#|~~~   ',
      '      |#|      ',
      '      |#|      ',
      '     /|#|\\     ',
    ],
    4,
  );
}

export function createGnarledOak(): TreeAsset {
  return buildTreeAsset(
    'oak',
    [
      '     .~~~~~.     ',
      '   .~#%@%@%#~.   ',
      '  /#%@#####@%#\\  ',
      ' /#%@##*#*##@%#\\ ',
      '(#%@##%@#@%##@%#)',
      '(#%@#########%@#)',
      ' \\#%@##%@%##@%#/ ',
      '  \\:#%#####%#:/  ',
      '   :,~\\|#|/~,:   ',
      '    :  |#|  ,    ',
      '       |#|       ',
      '      /|#|\\      ',
      '     //|#|\\\\     ',
    ],
    5,
  );
}

export function createWiltedTree(): TreeAsset {
  return buildTreeAsset(
    'wilted',
    [
      '   \\       /   ',
      '    \\  |  /    ',
      '  \\  \\ | /  /  ',
      '   \\__\\|/__/   ',
      '     : | :     ',
      '   \\  \\|/  /   ',
      '    \\__|__/    ',
      '      ,|       ',
      '       |       ',
      '      /|\\      ',
      '     / | \\     ',
    ],
    4,
  );
}

// ============================================================================
// TYPOGRAPHIC \ | / CYPRESS / PINE SPIRE ATLAS & SHADERS
// ============================================================================

interface SpireStroke {
  char: string;
  dx: number;
  dy: number;
  fontPx: number;
  rot: number;
}

/**
 * 6-cell crisp monospace stroke atlas matching GrassLayer's typographic `\ | /` language:
 *   Cells 0..3: Densely layered pine-needle bough clusters (`\`, `|`, `/`).
 *   Cell 4: Narrow upper-spire needle cluster.
 *   Cell 5: Tapered cypress crown tip.
 */
function buildSpireStrokeAtlas(): { texture: THREE.CanvasTexture; count: number } {
  const cells: readonly (readonly SpireStroke[])[] = [
    // Cell 0: Full lower-mid conifer cluster (\ / | \ / |)
    [
      { char: '/', dx: -36, dy: 24, fontPx: 42, rot: 0.10 },
      { char: '|', dx: -19, dy: 20, fontPx: 46, rot: -0.02 },
      { char: '\\', dx: -2, dy: 22, fontPx: 48, rot: -0.04 },
      { char: '/', dx: 17, dy: 21, fontPx: 46, rot: 0.04 },
      { char: '\\', dx: 36, dy: 24, fontPx: 42, rot: -0.10 },
      { char: '/', dx: -27, dy: -6, fontPx: 44, rot: 0.08 },
      { char: '|', dx: -9, dy: -10, fontPx: 48, rot: 0.0 },
      { char: '|', dx: 9, dy: -9, fontPx: 48, rot: 0.02 },
      { char: '\\', dx: 27, dy: -6, fontPx: 44, rot: -0.08 },
      { char: '/', dx: -14, dy: -34, fontPx: 40, rot: 0.06 },
      { char: '|', dx: 0, dy: -36, fontPx: 44, rot: 0.0 },
      { char: '\\', dx: 14, dy: -34, fontPx: 40, rot: -0.06 },
    ],
    // Cell 1: Dense interlocking bough strokes (\ | / | \)
    [
      { char: '\\', dx: -38, dy: 22, fontPx: 42, rot: -0.08 },
      { char: '/', dx: -20, dy: 24, fontPx: 46, rot: 0.06 },
      { char: '|', dx: 0, dy: 19, fontPx: 50, rot: 0.0 },
      { char: '\\', dx: 20, dy: 24, fontPx: 46, rot: -0.06 },
      { char: '/', dx: 38, dy: 22, fontPx: 42, rot: 0.08 },
      { char: '/', dx: -26, dy: -4, fontPx: 44, rot: 0.05 },
      { char: '\\', dx: -8, dy: -8, fontPx: 46, rot: -0.04 },
      { char: '/', dx: 10, dy: -7, fontPx: 46, rot: 0.04 },
      { char: '\\', dx: 28, dy: -4, fontPx: 44, rot: -0.06 },
      { char: '|', dx: -10, dy: -32, fontPx: 42, rot: 0.03 },
      { char: '|', dx: 10, dy: -32, fontPx: 42, rot: -0.03 },
    ],
    // Cell 2: Swept cypress fringe (/ | \ | / \)
    [
      { char: '/', dx: -34, dy: 26, fontPx: 44, rot: 0.12 },
      { char: '|', dx: -14, dy: 22, fontPx: 48, rot: 0.02 },
      { char: '|', dx: 4, dy: 20, fontPx: 48, rot: -0.02 },
      { char: '\\', dx: 22, dy: 22, fontPx: 46, rot: -0.06 },
      { char: '\\', dx: 38, dy: 26, fontPx: 40, rot: -0.12 },
      { char: '/', dx: -22, dy: -5, fontPx: 46, rot: 0.06 },
      { char: '|', dx: -2, dy: -9, fontPx: 50, rot: 0.0 },
      { char: '\\', dx: 18, dy: -6, fontPx: 46, rot: -0.06 },
      { char: '/', dx: -12, dy: -33, fontPx: 42, rot: 0.05 },
      { char: '|', dx: 2, dy: -35, fontPx: 44, rot: 0.0 },
      { char: '\\', dx: 16, dy: -33, fontPx: 42, rot: -0.05 },
    ],
    // Cell 3: Layered dark-pine inner tuft
    [
      { char: '|', dx: -32, dy: 20, fontPx: 44, rot: 0.06 },
      { char: '\\', dx: -15, dy: 18, fontPx: 48, rot: -0.03 },
      { char: '|', dx: 2, dy: 22, fontPx: 50, rot: 0.0 },
      { char: '/', dx: 19, dy: 18, fontPx: 48, rot: 0.03 },
      { char: '|', dx: 34, dy: 21, fontPx: 44, rot: -0.06 },
      { char: '/', dx: -20, dy: -10, fontPx: 46, rot: 0.07 },
      { char: '|', dx: 0, dy: -12, fontPx: 50, rot: 0.0 },
      { char: '\\', dx: 20, dy: -10, fontPx: 46, rot: -0.07 },
      { char: '|', dx: 0, dy: -36, fontPx: 44, rot: 0.0 },
    ],
    // Cell 4: Narrow upper-spire cluster
    [
      { char: '/', dx: -20, dy: 24, fontPx: 44, rot: 0.08 },
      { char: '|', dx: -6, dy: 20, fontPx: 48, rot: 0.01 },
      { char: '|', dx: 8, dy: 20, fontPx: 48, rot: -0.01 },
      { char: '\\', dx: 22, dy: 24, fontPx: 44, rot: -0.08 },
      { char: '/', dx: -13, dy: -8, fontPx: 44, rot: 0.06 },
      { char: '|', dx: 0, dy: -10, fontPx: 48, rot: 0.0 },
      { char: '\\', dx: 13, dy: -8, fontPx: 44, rot: -0.06 },
      { char: '|', dx: 0, dy: -36, fontPx: 44, rot: 0.0 },
    ],
    // Cell 5: Tapered cypress crown spire tip
    [
      { char: '/', dx: -16, dy: 28, fontPx: 44, rot: 0.09 },
      { char: '|', dx: 0, dy: 22, fontPx: 50, rot: 0.0 },
      { char: '\\', dx: 16, dy: 28, fontPx: 44, rot: -0.09 },
      { char: '/', dx: -10, dy: -4, fontPx: 42, rot: 0.06 },
      { char: '|', dx: 0, dy: -8, fontPx: 48, rot: 0.0 },
      { char: '\\', dx: 10, dy: -4, fontPx: 42, rot: -0.06 },
      { char: '|', dx: 0, dy: -36, fontPx: 42, rot: 0.0 },
    ],
  ];

  const tileW = 128;
  const tileH = 128;
  const canvas = document.createElement('canvas');
  canvas.width = cells.length * tileW;
  canvas.height = tileH;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Failed to acquire 2D context for typographic spire atlas');
  }

  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  for (let i = 0; i < cells.length; i++) {
    const cx = i * tileW + tileW * 0.5;
    const cy = tileH * 0.52;
    const strokes = cells[i];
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

  const texture = new THREE.CanvasTexture(canvas);
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.needsUpdate = true;

  return { texture, count: cells.length };
}

const SPIRE_VERTEX_SHADER = /* glsl */ `
  attribute vec3 aTreeOrigin;
  attribute vec3 aLocalPos;
  attribute vec2 aCardSize;
  attribute vec3 aCardAngles;   // (yaw, pitch, roll)
  attribute vec4 aLayerInfo;    // (heightNorm, radialNorm, glyphIdx, treePhase)
  attribute vec3 aOutwardDir;

  uniform float uTime;
  uniform float uWindSpeed;

  varying vec2 vUv;
  varying float vHeightNorm;
  varying float vRadialNorm;
  varying float vGlyphIdx;
  varying float vShadeVar;
  varying vec3 vOutwardDir;
  varying vec3 vWorldPos;

  mat3 rotY(float a) {
    float c = cos(a);
    float s = sin(a);
    return mat3(
       c, 0.0, s,
      0.0, 1.0, 0.0,
      -s, 0.0, c
    );
  }

  mat3 rotX(float a) {
    float c = cos(a);
    float s = sin(a);
    return mat3(
      1.0, 0.0, 0.0,
      0.0,  c,  -s,
      0.0,  s,   c
    );
  }

  mat3 rotZ(float a) {
    float c = cos(a);
    float s = sin(a);
    return mat3(
       c, -s, 0.0,
       s,  c, 0.0,
      0.0, 0.0, 1.0
    );
  }

  void main() {
    // Fast clip-space frustum cull per tree anchor so off-screen spires skip all trig/sway/raster work.
    vec4 treeClip = projectionMatrix * viewMatrix * vec4(aTreeOrigin.x, aTreeOrigin.y + 3.0, aTreeOrigin.z, 1.0);
    if (abs(treeClip.x) > treeClip.w * 1.28 || abs(treeClip.y) > treeClip.w * 1.42) {
      vUv = vec2(0.0);
      vHeightNorm = 0.0;
      vRadialNorm = 0.0;
      vGlyphIdx = 0.0;
      vShadeVar = 1.0;
      vOutwardDir = vec3(0.0, 1.0, 0.0);
      vWorldPos = vec3(0.0);
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }

    vUv = uv;
    vHeightNorm = aLayerInfo.x;
    vRadialNorm = aLayerInfo.y;
    vGlyphIdx = aLayerInfo.z;
    vShadeVar = 0.88 + 0.24 * fract(sin(aLayerInfo.w * 43.17 + aLocalPos.y * 7.3) * 1943.7);
    vOutwardDir = aOutwardDir;

    // Orient radial/crossed card cleanly in tree-local space.
    vec3 localQuad = vec3(position.x * aCardSize.x, position.y * aCardSize.y, 0.0);
    mat3 cardRot = rotY(aCardAngles.x) * rotX(aCardAngles.y) * rotZ(aCardAngles.z);
    vec3 cardPos = aLocalPos + cardRot * localQuad;

    // Gentle wind sway on upper canopy tiers tied to uWindSpeed and uTime.
    float hNorm = clamp(vHeightNorm + (uv.y - 0.5) * 0.12, 0.0, 1.0);
    float swayW = hNorm * hNorm;
    float wSpd = max(0.18, uWindSpeed);
    float phase = uTime * wSpd * 1.45 + aLayerInfo.w + aTreeOrigin.x * 0.11 + aTreeOrigin.z * 0.09;
    float gust = sin(phase) + 0.35 * sin(phase * 1.73 + 0.9);
    vec3 swayOffset = vec3(
      gust * 0.15 * swayW,
      -abs(gust) * 0.022 * swayW,
      cos(phase * 0.84 + 1.2) * 0.095 * swayW
    );

    vec3 worldPos = aTreeOrigin + cardPos + swayOffset;
    vWorldPos = worldPos;
    gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
  }
`;

const SPIRE_FRAGMENT_SHADER = /* glsl */ `
  precision highp float;

  uniform sampler2D uSpireAtlas;
  uniform float uGlyphCount;
  uniform vec3 uKeyLightDir;
  uniform vec3 uPlayerPos;
  uniform float uPlayerAuraRadius;
  uniform float uPlayerAuraIntensity;
  uniform float uSilverTreeContour;

  varying vec2 vUv;
  varying float vHeightNorm;
  varying float vRadialNorm;
  varying float vGlyphIdx;
  varying float vShadeVar;
  varying vec3 vOutwardDir;
  varying vec3 vWorldPos;

  const vec3 LUMA = vec3(0.299, 0.587, 0.114);

  void main() {
    vec2 atlasUv = vec2((vGlyphIdx + vUv.x) / uGlyphCount, vUv.y);
    float a = texture2D(uSpireAtlas, atlasUv).a;
    if (a < 0.36) discard;

    // Deep forest-black interior (#040d08), muted moonlit pine mid-layers (#1c4430),
    // and smooth clamped silver-green rim (#6ea88b) only along the moon-facing contour.
    vec3 colInterior = vec3(0.0157, 0.0510, 0.0314); // #040d08
    vec3 colMid      = vec3(0.1098, 0.2667, 0.1882); // #1c4430
    vec3 colRim      = vec3(0.4314, 0.6588, 0.5451); // #6ea88b

    float radialMix = smoothstep(0.12, 0.92, vRadialNorm);
    float vertShade = mix(0.68, 1.08, smoothstep(0.0, 0.85, vHeightNorm)) * mix(0.84, 1.06, vUv.y);
    vec3 col = mix(colInterior, colMid, radialMix * (0.58 + 0.42 * vHeightNorm)) * vertShade * vShadeVar;

    // Moon-facing contour rim (smooth, zero harsh specular spikes).
    vec3 outDir = normalize(vOutwardDir);
    vec3 moonDir = normalize(uKeyLightDir);
    float moonFace = smoothstep(0.10, 0.86, dot(outDir, moonDir));
    float contourWeight = moonFace
      * smoothstep(0.32, 0.96, vRadialNorm)
      * (0.45 + 0.55 * vHeightNorm)
      * clamp(uSilverTreeContour * 1.15, 0.35, 1.15);
    col = mix(col, colRim, clamp(contourWeight * 0.86, 0.0, 0.86));

    // Subtle local player proximity lift on lower skirts when standing near a tree.
    float distP = length(vWorldPos.xz - uPlayerPos.xz);
    float pAura = 1.0 - smoothstep(0.6, max(1.6, uPlayerAuraRadius + 0.8), distP);
    pAura *= pAura * (1.0 - smoothstep(0.15, 0.72, vHeightNorm));
    col += colMid * pAura * uPlayerAuraIntensity * 0.22;

    // Hard luma cap <= 0.75 guarantees zero white popping or bloom blowouts.
    float lum = dot(col, LUMA);
    if (lum > 0.75) {
      col *= 0.75 / max(lum, 0.0001);
    }

    gl_FragColor = vec4(col, 1.0);
  }
`;

function liftWiltedMaterials(tree: THREE.Group): void {
  tree.traverse((node) => {
    if (!(node instanceof THREE.Mesh)) return;
    node.castShadow = true;
    const mat = node.material;
    if (mat instanceof THREE.MeshStandardMaterial && !node.userData.isEmissive) {
      mat.color.offsetHSL(0, 0, 0.14);
      mat.emissive = mat.color.clone().multiplyScalar(0.05);
      applyV2SurfacePatch(mat, {
        normalKind: 'bark',
        normalScale: 1.95,
        isCharacter: false,
        isTreeCanopy: false,
      });
    }
  });
}

/**
 * Level 1 typographic forest layer:
 * - `object3D` (in `worldScene` / `worldRT`): normal-mapped World-ASCII trunks, dark base
 *   shadow skirts, narrow dark opaque inner spire cores (`castShadow = true`), and blighted
 *   wilted deadwood trees.
 * - `canopyObject3D` (in `canopyScene` / `canopyRT`): single instanced draw call of densely
 *   stacked, overlapping radial/crossed `\ | /` typographic stroke cards with moonlit contour
 *   rim (luma capped `<= 0.75`) and gentle wind sway.
 */
export class ForestLayer implements IRenderLayer {
  public readonly object3D = new THREE.Group();
  public readonly canopyObject3D = new THREE.Group();

  private readonly spireAtlas: THREE.CanvasTexture;
  private readonly spireAtlasCount: number;
  private readonly trunkGeo: THREE.CylinderGeometry;
  private readonly skirtGeo: THREE.ConeGeometry;
  private readonly coreGeo: THREE.ConeGeometry;
  private readonly trunkMat: THREE.MeshStandardMaterial;
  private readonly skirtMat: THREE.MeshStandardMaterial;
  private readonly coreMat: THREE.MeshStandardMaterial;
  private readonly canopyMaterial: THREE.ShaderMaterial;

  private wiltedTrees: THREE.Group[] = [];
  private trunkInstanced: THREE.InstancedMesh | null = null;
  private skirtInstanced: THREE.InstancedMesh | null = null;
  private coreInstanced: THREE.InstancedMesh | null = null;
  private canopyGeo: THREE.InstancedBufferGeometry | null = null;
  private colliders: Array<{ x: number; y: number; radius: number }> = [];

  constructor(
    placements: TreePlacement[],
    config: Readonly<V2RenderConfig> = V2_RENDER_DEFAULTS,
  ) {
    this.object3D.userData.isWorldReflection = true;

    const atlas = buildSpireStrokeAtlas();
    this.spireAtlas = atlas.texture;
    this.spireAtlasCount = atlas.count;

    // Shared World-ASCII trunk, base shadow skirt, and narrow dark opaque inner core.
    this.trunkGeo = new THREE.CylinderGeometry(0.14, 0.28, 1.85, 7);
    this.trunkGeo.translate(0, 0.62, 0);

    this.skirtGeo = new THREE.ConeGeometry(0.76, 0.22, 9);
    this.skirtGeo.translate(0, 0.08, 0);

    this.coreGeo = new THREE.ConeGeometry(0.46, 4.35, 7);
    this.coreGeo.translate(0, 3.45, 0);

    this.trunkMat = new THREE.MeshStandardMaterial({
      color: 0x3b2a1e,
      roughness: 0.9,
      metalness: 0.03,
      flatShading: true,
    });
    applyV2SurfacePatch(this.trunkMat, {
      normalKind: 'bark',
      normalScale: 1.85,
      isCharacter: false,
      isTreeCanopy: false,
    });

    this.skirtMat = new THREE.MeshStandardMaterial({
      color: 0x060c09,
      roughness: 0.98,
      metalness: 0.0,
      flatShading: true,
    });

    this.coreMat = new THREE.MeshStandardMaterial({
      color: 0x040d08,
      roughness: 0.95,
      metalness: 0.0,
      flatShading: true,
    });

    const keyRad = (config.keyLightAngle * Math.PI) / 180;
    const keyDir = new THREE.Vector3(
      Math.sin(keyRad) * 24,
      20,
      Math.cos(keyRad) * 24,
    ).normalize();

    this.canopyMaterial = new THREE.ShaderMaterial({
      vertexShader: SPIRE_VERTEX_SHADER,
      fragmentShader: SPIRE_FRAGMENT_SHADER,
      uniforms: {
        uSpireAtlas: { value: this.spireAtlas },
        uGlyphCount: { value: this.spireAtlasCount },
        uTime: { value: 0 },
        uWindSpeed: { value: config.windSpeed },
        uKeyLightDir: { value: keyDir },
        uPlayerPos: { value: new THREE.Vector3(0, 0, 0) },
        uPlayerAuraRadius: { value: config.playerAuraRadius },
        uPlayerAuraIntensity: { value: config.playerAuraIntensity },
        uSilverTreeContour: { value: config.silverTreeContour },
      },
      side: THREE.DoubleSide,
      transparent: false,
      depthTest: true,
      depthWrite: true,
    });

    this.build(placements);
  }

  /** Rebuild the forest trunks, opaque cores, and instanced typographic spire cards. */
  public rebuild(placements: TreePlacement[]): void {
    this.disposeDynamicResources();
    this.object3D.clear();
    this.canopyObject3D.clear();
    this.colliders = [];
    this.build(placements);
  }

  public getColliders(): Array<{ x: number; y: number; radius: number }> {
    return this.colliders;
  }

  public setConfig(config: Readonly<V2RenderConfig>): void {
    this.canopyMaterial.uniforms.uWindSpeed.value = config.windSpeed;
    this.canopyMaterial.uniforms.uPlayerAuraRadius.value = config.playerAuraRadius;
    this.canopyMaterial.uniforms.uPlayerAuraIntensity.value = config.playerAuraIntensity;
    this.canopyMaterial.uniforms.uSilverTreeContour.value = config.silverTreeContour;
  }

  public setKeyLightDir(dir: THREE.Vector3): void {
    (this.canopyMaterial.uniforms.uKeyLightDir.value as THREE.Vector3).copy(dir).normalize();
  }

  public update(ctx: FrameContext): void {
    this.canopyMaterial.uniforms.uTime.value = ctx.elapsed;
    (this.canopyMaterial.uniforms.uPlayerPos.value as THREE.Vector3).set(
      ctx.playerPos.x,
      0,
      -ctx.playerPos.y,
    );
  }

  public dispose(): void {
    untrackV2Materials(this.object3D);
    this.disposeDynamicResources();
    this.object3D.clear();
    this.canopyObject3D.clear();
    this.trunkGeo.dispose();
    this.skirtGeo.dispose();
    this.coreGeo.dispose();
    this.trunkMat.dispose();
    this.skirtMat.dispose();
    this.coreMat.dispose();
    this.canopyMaterial.dispose();
    this.spireAtlas.dispose();
  }

  private disposeDynamicResources(): void {
    for (const tree of this.wiltedTrees) disposeModelTree(tree);
    this.wiltedTrees = [];
    this.trunkInstanced?.dispose();
    this.trunkInstanced = null;
    this.skirtInstanced?.dispose();
    this.skirtInstanced = null;
    this.coreInstanced?.dispose();
    this.coreInstanced = null;
    if (this.canopyGeo) {
      this.canopyGeo.dispose();
      this.canopyGeo = null;
    }
  }

  private build(placements: TreePlacement[]): void {
    // Collect per-tree transforms (for 3 instanced worldRT draw calls) and per-card canopy data.
    const spireTrees: Array<{
      x: number;
      y: number;
      z: number;
      sx: number;
      sy: number;
      sz: number;
      rotY: number;
    }> = [];
    const origins: number[] = [];
    const localPositions: number[] = [];
    const cardSizes: number[] = [];
    const cardAngles: number[] = [];
    const layerInfos: number[] = [];
    const outwardDirs: number[] = [];

    const pushCard = (
      ox: number,
      oy: number,
      oz: number,
      lx: number,
      ly: number,
      lz: number,
      w: number,
      h: number,
      yaw: number,
      pitch: number,
      roll: number,
      heightNorm: number,
      radialNorm: number,
      glyphIdx: number,
      treePhase: number,
      dirX: number,
      dirY: number,
      dirZ: number,
    ): void => {
      origins.push(ox, oy, oz);
      localPositions.push(lx, ly, lz);
      cardSizes.push(w, h);
      cardAngles.push(yaw, pitch, roll);
      layerInfos.push(heightNorm, radialNorm, glyphIdx, treePhase);
      const len = Math.hypot(dirX, dirY, dirZ) || 1;
      outwardDirs.push(dirX / len, dirY / len, dirZ / len);
    };

    for (let tIdx = 0; tIdx < placements.length; tIdx++) {
      const p = placements[tIdx];
      const scale = p.scale ?? 1.0;
      const baseY = p.elevation ?? 0;

      if (p.kind === 'wilted') {
        const wilted = createTreeWiltedModel();
        wilted.position.set(p.worldX, baseY, -p.worldY);
        wilted.scale.setScalar(scale);
        setCastShadow(wilted, true);
        liftWiltedMaterials(wilted);
        this.object3D.add(wilted);
        this.wiltedTrees.push(wilted);

        this.colliders.push({
          x: p.worldX,
          y: p.worldY + 0.35 * scale,
          radius: 0.65 * scale,
        });
        continue;
      }

      // Deterministic per-tree hash so each spire has natural height/slenderness & card twist.
      const h1 = Math.abs(Math.sin(p.worldX * 12.9898 + p.worldY * 78.233 + tIdx * 1.37) * 43758.5453) % 1;
      const h2 = Math.abs(Math.sin(p.worldX * 39.346 + p.worldY * 11.135 + tIdx * 2.91) * 28461.2193) % 1;
      const widthMul = p.kind === 'oak' ? 1.14 : 0.94 + h1 * 0.12;
      const heightMul = (p.kind === 'oak' ? 1.04 : 1.10) + (h2 - 0.5) * 0.16;
      const treePhase = h1 * Math.PI * 2;

      // 1. Record transform for instanced World-ASCII trunk, dark base shadow skirt, and opaque inner core.
      spireTrees.push({
        x: p.worldX,
        y: baseY,
        z: -p.worldY,
        sx: scale * widthMul,
        sy: scale * heightMul,
        sz: scale * widthMul,
        rotY: treePhase,
      });

      this.colliders.push({
        x: p.worldX,
        y: p.worldY + 0.25 * scale,
        radius: (p.kind === 'oak' ? 0.56 : 0.44) * scale,
      });

      // 2. Densely stacked overlapping radial/crossed rings of \ | / typographic stroke cards.
      const ox = p.worldX;
      const oy = baseY;
      const oz = -p.worldY;
      const totalHeight = 5.75 * scale * heightMul;
      const canopyStart = 1.18 * scale * heightMul;
      const canopySpan = totalHeight - canopyStart;
      const baseRadius = 1.08 * scale * widthMul;

      const tiers = 9;
      for (let tier = 0; tier < tiers; tier++) {
        const t = tier / (tiers - 1); // 0 = lower boughs, 1 = spire apex
        const ly = canopyStart + t * canopySpan;
        // Cypress/pine silhouette: gentle belly around t = 0.16 tapering smoothly to a crisp point.
        const profile = Math.pow(1.0 - t, 0.78) * (0.86 + 0.24 * Math.sin(Math.min(1, t * 2.2) * Math.PI));
        const tierRadius = Math.max(0.08 * scale, baseRadius * profile);
        const tierTwist = treePhase + tier * 0.92;

        if (tier >= tiers - 2) {
          // Crown spire tip: 3 crossed vertical cards tapering cleanly into a sharp \ | / point.
          const crownCards = 3;
          const cardW = (tier === tiers - 1 ? 0.62 : 0.86) * scale * widthMul;
          const cardH = (tier === tiers - 1 ? 1.05 : 1.02) * scale * heightMul;
          const glyph = tier === tiers - 1 ? 5 : 4;
          for (let c = 0; c < crownCards; c++) {
            const ang = tierTwist + (c / crownCards) * Math.PI;
            const rOff = tier === tiers - 1 ? 0.04 * scale : tierRadius * 0.35;
            const lx = Math.cos(ang) * rOff;
            const lz = Math.sin(ang) * rOff;
            pushCard(
              ox, oy, oz,
              lx, ly, lz,
              cardW, cardH,
              ang + Math.PI * 0.5,
              0.04,
              (c - 1) * 0.04,
              t,
              0.78 + t * 0.22,
              glyph,
              treePhase + c * 0.4,
              Math.cos(ang) * 0.6,
              0.75,
              Math.sin(ang) * 0.6,
            );
          }
          continue;
        }

        // Outer radial ring: 5-6 overlapping angled stroke cards defining the conifer silhouette.
        const outerCount = tier < 4 ? 6 : 5;
        const outerCardW = Math.max(0.68, tierRadius * 1.18) * (0.94 + 0.12 * ((tier + tIdx) % 2));
        const outerCardH = (0.92 + (1.0 - t) * 0.26) * scale * heightMul;
        const glyphBase = tier >= 5 ? 4 : (tier + tIdx) % 4;

        for (let c = 0; c < outerCount; c++) {
          const ang = tierTwist + (c / outerCount) * Math.PI * 2;
          const jitterR = 0.86 + 0.18 * (((c * 3 + tier) % 5) / 4);
          const r = tierRadius * jitterR;
          const lx = Math.cos(ang) * r;
          const lz = Math.sin(ang) * r;
          // Tangent-facing card tilted slightly outward like drooping pine boughs.
          const yaw = Math.atan2(lx, lz);
          const pitch = -0.18 - (1.0 - t) * 0.08;
          const roll = ((c % 2 === 0 ? 1 : -1) * 0.07);
          const glyph = tier >= 5 ? 4 : (glyphBase + c) % 4;

          pushCard(
            ox, oy, oz,
            lx, ly, lz,
            outerCardW, outerCardH,
            yaw, pitch, roll,
            t,
            0.78 + 0.22 * jitterR,
            glyph,
            treePhase + c * 0.37,
            Math.cos(ang),
            0.34 + t * 0.28,
            Math.sin(ang),
          );
        }

        // Inner dark-pine fill ring (for lower/mid tiers) wrapping closely around the inner core
        // so interior depth reads rich forest-black (#040d08) with zero bald gaps.
        if (tier < 6) {
          const innerCount = 3;
          const innerR = tierRadius * 0.46;
          const innerW = Math.max(0.58, tierRadius * 1.05);
          const innerH = outerCardH * 0.94;
          for (let c = 0; c < innerCount; c++) {
            const ang = tierTwist + 0.52 + (c / innerCount) * Math.PI * 2;
            const lx = Math.cos(ang) * innerR;
            const lz = Math.sin(ang) * innerR;
            const yaw = Math.atan2(lx, lz);
            pushCard(
              ox, oy, oz,
              lx, ly - 0.08 * scale, lz,
              innerW, innerH,
              yaw, -0.10, 0.0,
              t,
              0.24 + t * 0.14,
              (c + tier) % 4,
              treePhase + c * 0.71,
              Math.cos(ang) * 0.7,
              0.25,
              Math.sin(ang) * 0.7,
            );
          }
        }
      }
    }

    // Build 3 instanced meshes (trunks, base shadow skirts, dark opaque inner cores) in worldScene.
    if (spireTrees.length > 0) {
      const count = spireTrees.length;
      const trunkMesh = new THREE.InstancedMesh(this.trunkGeo, this.trunkMat, count);
      trunkMesh.castShadow = true;
      trunkMesh.receiveShadow = true;
      trunkMesh.frustumCulled = false;

      const skirtMesh = new THREE.InstancedMesh(this.skirtGeo, this.skirtMat, count);
      skirtMesh.castShadow = false;
      skirtMesh.receiveShadow = true;
      skirtMesh.frustumCulled = false;

      const coreMesh = new THREE.InstancedMesh(this.coreGeo, this.coreMat, count);
      coreMesh.castShadow = true;
      coreMesh.receiveShadow = false;
      coreMesh.frustumCulled = false;

      const dummy = new THREE.Object3D();
      for (let i = 0; i < count; i++) {
        const st = spireTrees[i];
        dummy.position.set(st.x, st.y, st.z);
        dummy.scale.set(st.sx, st.sy, st.sz);

        dummy.rotation.set(0, st.rotY, 0);
        dummy.updateMatrix();
        trunkMesh.setMatrixAt(i, dummy.matrix);

        dummy.rotation.set(0, 0, 0);
        dummy.updateMatrix();
        skirtMesh.setMatrixAt(i, dummy.matrix);

        dummy.rotation.set(0, st.rotY * 0.7, 0);
        dummy.updateMatrix();
        coreMesh.setMatrixAt(i, dummy.matrix);
      }
      trunkMesh.instanceMatrix.needsUpdate = true;
      skirtMesh.instanceMatrix.needsUpdate = true;
      coreMesh.instanceMatrix.needsUpdate = true;

      this.trunkInstanced = trunkMesh;
      this.skirtInstanced = skirtMesh;
      this.coreInstanced = coreMesh;
      this.object3D.add(trunkMesh, skirtMesh, coreMesh);
    }

    const instanceCount = origins.length / 3;
    if (instanceCount === 0) return;

    const baseQuad = new THREE.PlaneGeometry(1, 1);
    const geo = new THREE.InstancedBufferGeometry();
    geo.index = baseQuad.index;
    geo.attributes.position = baseQuad.attributes.position;
    geo.attributes.uv = baseQuad.attributes.uv;
    geo.setAttribute('aTreeOrigin', new THREE.InstancedBufferAttribute(new Float32Array(origins), 3));
    geo.setAttribute('aLocalPos', new THREE.InstancedBufferAttribute(new Float32Array(localPositions), 3));
    geo.setAttribute('aCardSize', new THREE.InstancedBufferAttribute(new Float32Array(cardSizes), 2));
    geo.setAttribute('aCardAngles', new THREE.InstancedBufferAttribute(new Float32Array(cardAngles), 3));
    geo.setAttribute('aLayerInfo', new THREE.InstancedBufferAttribute(new Float32Array(layerInfos), 4));
    geo.setAttribute('aOutwardDir', new THREE.InstancedBufferAttribute(new Float32Array(outwardDirs), 3));
    geo.instanceCount = instanceCount;

    const mesh = new THREE.Mesh(geo, this.canopyMaterial);
    mesh.frustumCulled = false;
    this.canopyGeo = geo;
    this.canopyObject3D.add(mesh);
  }
}

/** Deterministic pseudo-random helper so legacy/custom forests stay consistent across reloads */
function seededRand(seed: number): () => number {
  let s = seed % 2147483647;
  if (s <= 0) s += 2147483646;
  return () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

/** Generates a sparse perimeter forest ring for custom/legacy maps */
export function generateRiversideForest(terrain: TerrainGrid, seed = 42): TreePlacement[] {
  const rand = seededRand(seed);
  const placements: TreePlacement[] = [];

  const isBlocked = (x: number, y: number): boolean => {
    if (terrain.getRiverSDF(x, y) < 2.4) return true;
    if (terrain.getPathMask(x, y) > 0.15) return true;
    for (const p of placements) {
      if (Math.hypot(x - p.worldX, y - p.worldY) < 3.0) return true;
    }
    return false;
  };

  const PERIMETER_MIN = 46;
  const PERIMETER_MAX = 60;

  for (let i = 0; i < 4000 && placements.length < 260; i++) {
    const r = Math.sqrt(rand()) * (PERIMETER_MAX - PERIMETER_MIN) + PERIMETER_MIN;
    const a = rand() * Math.PI * 2;
    const x = Math.cos(a) * r;
    const y = Math.sin(a) * r;

    if (isBlocked(x, y)) continue;

    const roll = rand();
    let kind: TreeKind;
    if (y > 14 && roll < 0.45) {
      kind = 'wilted';
    } else if (roll < 0.62) {
      kind = 'pine';
    } else if (roll < 0.9) {
      kind = 'oak';
    } else {
      kind = 'wilted';
    }

    const elev = terrain.hasElevation ? terrain.getHeightAt(x, y) - 0.12 : 0;
    placements.push({
      kind,
      worldX: x,
      worldY: y,
      scale: 1.05 + rand() * 0.45,
      elevation: elev,
    });
  }

  return placements;
}
