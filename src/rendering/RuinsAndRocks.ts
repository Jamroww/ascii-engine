import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { TerrainGrid } from '../core/TerrainGrid';
import type {
  GeneratedLevel1World,
  RoadPillarPlacement,
  RuinPad,
  StonePlacement,
} from '../world/ProceduralWorldGen';
import {
  applyV2SurfacePatch,
  untrackV2Materials,
  type ProceduralNormalKind,
} from './ProceduralNormals';

export interface ProceduralWorldBuildResult {
  root: THREE.Group;
  colliders: Array<{ x: number; y: number; radius: number }>;
  grassExclusions: Array<{ x: number; y: number; radius: number }>;
  grassDarkSpots: Array<{ x: number; y: number; radius: number; strength: number }>;
  dispose: () => void;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function configureAntialiasedNormalMap(mat: THREE.MeshStandardMaterial): void {
  const map = mat.normalMap;
  if (!map) return;
  map.minFilter = THREE.LinearMipmapLinearFilter;
  map.magFilter = THREE.LinearFilter;
  map.generateMipmaps = true;
  map.anisotropy = Math.max(map.anisotropy, 4);
  map.needsUpdate = true;
}

/**
 * Apply the locked V2.2 tonal compression (~0.16 readable dark floor, ~0.72 highlight shoulder)
 * so ruins, pillars, and river boulders render with crisp stepped ASCII relief and zero flicker.
 */
function applyV2TonalCompression(mat: THREE.MeshStandardMaterial): void {
  const prevCompile = mat.onBeforeCompile;
  const prevKey = mat.customProgramCacheKey;
  mat.customProgramCacheKey = () => `${prevKey.call(mat)}|v22-ruin-tonal-lod`;
  mat.onBeforeCompile = (shader, renderer) => {
    prevCompile.call(mat, shader, renderer);
    const snippet = `
      {
        vec3 assetCol = max(outgoingLight, vec3(0.0));
        vec3 baseTint = max(diffuseColor.rgb, vec3(0.14, 0.16, 0.18));
        vec3 shadowFloor = mix(vec3(0.0075, 0.0085, 0.0105), baseTint * 0.036, 0.45);
        assetCol = max(assetCol, shadowFloor);
        assetCol = assetCol / (vec3(1.0) + assetCol * 0.55);
        float assetLuma = dot(assetCol, vec3(0.299, 0.587, 0.114));
        if (assetLuma > 0.72) {
          assetCol *= 0.72 / max(assetLuma, 0.001);
        }
        outgoingLight = assetCol;
      }
    `;
    if (shader.fragmentShader.includes('#include <opaque_fragment>')) {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <opaque_fragment>',
        `${snippet}\n#include <opaque_fragment>`,
      );
    }
  };
  mat.needsUpdate = true;
}

function createPatchedMaterial(
  colorHex: number,
  normalKind: ProceduralNormalKind,
  normalScale: number,
  roughness: number,
  metalness = 0.04,
): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({
    color: colorHex,
    roughness,
    metalness,
    flatShading: true,
  });
  mat.userData.baseColor = mat.color.clone();
  applyV2SurfacePatch(mat, {
    normalKind,
    normalScale,
    isCharacter: false,
    isTreeCanopy: false,
  });
  configureAntialiasedNormalMap(mat);
  applyV2TonalCompression(mat);
  return mat;
}

/**
 * Create a deterministic low-poly sculpted rock geometry with organic facets and a
 * slightly flattened underside so river boulders, bank stones, and outcrops read naturally.
 */
function createSculptedRockGeometry(
  seed: number,
  detail: number,
  flattenBottom: number,
  stretchX: number,
  stretchZ: number,
): THREE.BufferGeometry {
  const raw =
    detail === 0
      ? new THREE.DodecahedronGeometry(1.0, 0)
      : new THREE.IcosahedronGeometry(1.0, 1);
  const geo = raw.index ? raw.toNonIndexed() : raw;
  if (raw !== geo) raw.dispose();

  const pos = geo.attributes.position as THREE.BufferAttribute;
  const rand = createMulberry32(seed);
  // Deterministic directional lobes so vertices sharing the same spatial coordinate deform identically.
  const lobes: Array<{ nx: number; ny: number; nz: number; amp: number }> = [];
  for (let i = 0; i < 6; i++) {
    const a = rand() * Math.PI * 2;
    const u = rand() * 2 - 1;
    const r = Math.sqrt(Math.max(0, 1 - u * u));
    lobes.push({
      nx: Math.cos(a) * r,
      ny: u,
      nz: Math.sin(a) * r,
      amp: 0.14 + rand() * 0.18,
    });
  }

  for (let i = 0; i < pos.count; i++) {
    let x = pos.getX(i);
    let y = pos.getY(i);
    let z = pos.getZ(i);
    const len = Math.hypot(x, y, z) || 1;
    const dx = x / len;
    const dy = y / len;
    const dz = z / len;

    let disp = 0.88;
    for (let l = 0; l < lobes.length; l++) {
      const lb = lobes[l];
      const dot = dx * lb.nx + dy * lb.ny + dz * lb.nz;
      disp += Math.max(0, dot) * lb.amp;
    }

    x = dx * disp * stretchX;
    y = dy * disp;
    z = dz * disp * stretchZ;

    if (y < 0) {
      y *= flattenBottom;
    }

    pos.setXYZ(i, x, y, z);
  }

  // Re-normalize vertical span so local y runs cleanly from -0.5 to +0.5.
  geo.computeBoundingBox();
  const bb = geo.boundingBox;
  if (bb) {
    const h = Math.max(0.01, bb.max.y - bb.min.y);
    const midY = (bb.max.y + bb.min.y) * 0.5;
    for (let i = 0; i < pos.count; i++) {
      pos.setY(i, (pos.getY(i) - midY) / h);
    }
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();
  return geo;
}

interface RuinBuildCtx {
  root: THREE.Group;
  terrain: TerrainGrid;
  geometries: THREE.BufferGeometry[];
  /** Per-material world-space geometry buckets merged into 1 draw call per material. */
  mergedBuckets: Map<THREE.Material, THREE.BufferGeometry[]>;
  colliders: Array<{ x: number; y: number; radius: number }>;
  grassExclusions: Array<{ x: number; y: number; radius: number }>;
  grassDarkSpots: Array<{ x: number; y: number; radius: number; strength: number }>;
  stoneWallMat: THREE.MeshStandardMaterial;
  stoneDarkMat: THREE.MeshStandardMaterial;
  stoneTrimMat: THREE.MeshStandardMaterial;
  rubbleMat: THREE.MeshStandardMaterial;
  timberMat: THREE.MeshStandardMaterial;
  rubbleRockGeo: THREE.BufferGeometry;
}

const mergePosScratch = new THREE.Vector3();
const mergeQuatScratch = new THREE.Quaternion();
const mergeEulerScratch = new THREE.Euler();
const mergeScaleScratch = new THREE.Vector3();
const mergeMatScratch = new THREE.Matrix4();

function trackGeo<T extends THREE.BufferGeometry>(ctx: RuinBuildCtx, geo: T): T {
  ctx.geometries.push(geo);
  return geo;
}

function addSeatedMesh(
  ctx: RuinBuildCtx,
  geo: THREE.BufferGeometry,
  mat: THREE.Material,
  worldX: number,
  worldY: number,
  yOffset: number,
  rotY = 0,
  rotX = 0,
  rotZ = 0,
  scaleX = 1,
  scaleY = 1,
  scaleZ = 1,
): void {
  const baseH = ctx.terrain.getHeightAt(worldX, worldY) - 0.2;
  const baked = geo.index ? geo.toNonIndexed() : geo.clone();
  mergePosScratch.set(worldX, baseH + yOffset, -worldY);
  mergeEulerScratch.set(rotX, rotY, rotZ);
  mergeQuatScratch.setFromEuler(mergeEulerScratch);
  mergeScaleScratch.set(scaleX, scaleY, scaleZ);
  mergeMatScratch.compose(mergePosScratch, mergeQuatScratch, mergeScaleScratch);
  baked.applyMatrix4(mergeMatScratch);

  // Strip extra attributes and ensure position/normal/uv match for clean mergeGeometries.
  if (!baked.attributes.normal) baked.computeVertexNormals();
  if (!baked.attributes.uv) {
    const count = baked.attributes.position.count;
    baked.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(count * 2), 2));
  }

  let bucket = ctx.mergedBuckets.get(mat);
  if (!bucket) {
    bucket = [];
    ctx.mergedBuckets.set(mat, bucket);
  }
  bucket.push(baked);
}

/** Scatter a tight spilled rubble pile around a broken wall end or collapsed corner. */
function addRubblePile(
  ctx: RuinBuildCtx,
  cx: number,
  cy: number,
  count: number,
  spread: number,
  rand: () => number,
  registerGrassExclude = true,
): void {
  for (let i = 0; i < count; i++) {
    const ang = rand() * Math.PI * 2;
    const dist = Math.sqrt(rand()) * spread;
    const rx = cx + Math.cos(ang) * dist;
    const ry = cy + Math.sin(ang) * dist;
    const s = 0.28 + rand() * 0.44;
    const isBlock = rand() < 0.42;
    const mat = rand() < 0.5 ? ctx.rubbleMat : ctx.stoneDarkMat;

    if (isBlock) {
      const geo = trackGeo(
        ctx,
        new THREE.BoxGeometry(s * 1.45, s * 0.85, s * 1.15),
      );
      addSeatedMesh(
        ctx,
        geo,
        mat,
        rx,
        ry,
        s * 0.34,
        rand() * Math.PI * 2,
        (rand() - 0.5) * 0.45,
        (rand() - 0.5) * 0.45,
      );
    } else {
      addSeatedMesh(
        ctx,
        ctx.rubbleRockGeo,
        mat,
        rx,
        ry,
        s * 0.32,
        rand() * Math.PI * 2,
        (rand() - 0.5) * 0.35,
        (rand() - 0.5) * 0.35,
        s * 1.15,
        s * 0.78,
        s * 1.05,
      );
    }
  }
  if (registerGrassExclude) {
    ctx.grassExclusions.push({ x: cx, y: cy, radius: Math.max(0.75, spread * 0.72) });
  }
}

/**
 * Add a segmented ruined stone wall between `(ax, ay)` and `(bx, by)` with stepped
 * jagged battlements, seated per-segment at `getHeightAt - 0.20`, registering tight
 * colliders and grass exclusions ONLY along the solid wall body (never the courtyard).
 */
function addRuinedWallRun(
  ctx: RuinBuildCtx,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  thickness: number,
  minH: number,
  maxH: number,
  battlements: boolean,
  rand: () => number,
): void {
  const dx = bx - ax;
  const dy = by - ay;
  const totalLen = Math.hypot(dx, dy);
  if (totalLen < 0.6) return;

  const rotY = Math.atan2(dy, dx);
  const segCount = Math.max(1, Math.round(totalLen / 1.85));
  const segLen = totalLen / segCount;

  for (let i = 0; i < segCount; i++) {
    const t = (i + 0.5) / segCount;
    const sx = ax + dx * t;
    const sy = ay + dy * t;

    // Taper height organically near broken wall ends.
    const endFactor = Math.min(i, segCount - 1 - i) === 0 && segCount > 2 ? 0.72 : 1.0;
    const h = (minH + rand() * (maxH - minH)) * endFactor;

    // Base plinth course (darker damp lower masonry).
    const baseH = Math.min(0.65, h * 0.34);
    const baseGeo = trackGeo(ctx, new THREE.BoxGeometry(segLen + 0.14, baseH, thickness + 0.16));
    addSeatedMesh(ctx, baseGeo, ctx.stoneDarkMat, sx, sy, baseH * 0.5, rotY);

    // Main weathered ashlar wall body.
    const bodyGeo = trackGeo(ctx, new THREE.BoxGeometry(segLen + 0.08, h, thickness));
    addSeatedMesh(ctx, bodyGeo, ctx.stoneWallMat, sx, sy, h * 0.5 + 0.06, rotY);

    // Jagged stepped battlements / broken parapet merlons on castle keep walls.
    if (battlements && h > 1.8) {
      const merlonCount = rand() < 0.7 ? 2 : 1;
      for (let m = 0; m < merlonCount; m++) {
        if (rand() < 0.28) continue; // snapped missing tooth
        const frac = merlonCount === 1 ? 0 : m === 0 ? -0.26 : 0.26;
        const mx = sx + (dx / totalLen) * segLen * frac;
        const my = sy + (dy / totalLen) * segLen * frac;
        const mh = 0.42 + rand() * 0.48;
        const mGeo = trackGeo(ctx, new THREE.BoxGeometry(segLen * 0.42, mh, thickness * 0.92));
        addSeatedMesh(
          ctx,
          mGeo,
          m % 2 === 0 ? ctx.stoneTrimMat : ctx.stoneWallMat,
          mx,
          my,
          h + mh * 0.5,
          rotY,
          (rand() - 0.5) * 0.08,
          (rand() - 0.5) * 0.10,
        );
      }
    }

    // Tight solid collider & grass exclusion ONLY under this wall segment.
    const colR = Math.max(thickness * 0.65, segLen * 0.46);
    ctx.colliders.push({ x: sx, y: sy, radius: colR });
    ctx.grassExclusions.push({ x: sx, y: sy, radius: colR + 0.32 });
    ctx.grassDarkSpots.push({ x: sx, y: sy, radius: colR + 1.4, strength: 0.42 });
  }
}

/**
 * Kit 1 — `kind: 'keep'` (Ruined Castle / Keep):
 * Broken U-shaped perimeter walls with jagged stepped battlements and collapsed breach
 * gaps, 2 partial snapped corner watchtowers, and spilled masonry rubble around the breaks.
 * Open interior courtyard allows walking, combat, and natural grass/wildflower regrowth.
 */
function buildKeepRuin(ctx: RuinBuildCtx, pad: RuinPad, rand: () => number): void {
  const cx = pad.x;
  const cy = pad.z;
  const halfW = Math.max(4.6, pad.radius * 0.78);
  const halfD = Math.max(4.4, pad.radius * 0.74);

  // Corner coordinates (south-west breach opens wide toward the approaching trail).
  const nwX = cx - halfW;
  const nwY = cy + halfD;
  const neX = cx + halfW;
  const neY = cy + halfD;
  const swX = cx - halfW;
  const swY = cy - halfD;
  const seX = cx + halfW;
  const seY = cy - halfD;

  // North curtain wall with a collapsed central breach gap.
  addRuinedWallRun(ctx, nwX + 1.3, nwY, cx - 1.5, nwY, 1.05, 2.5, 3.6, true, rand);
  addRuinedWallRun(ctx, cx + 1.9, neY, neX - 1.2, neY, 1.05, 2.2, 3.4, true, rand);
  addRubblePile(ctx, cx + 0.2, nwY, 7, 1.75, rand);

  // East perimeter wall (mostly standing, broken stepping down toward south-east).
  addRuinedWallRun(ctx, neX, neY - 1.3, neX, cy - 0.6, 1.0, 2.3, 3.5, true, rand);
  addRuinedWallRun(ctx, neX, cy - 2.4, seX, seY + 0.4, 0.95, 1.1, 2.1, false, rand);
  addRubblePile(ctx, neX, cy - 1.5, 6, 1.4, rand);

  // West perimeter wall (partial northern half + broken southern stub leaving a wide courtyard opening).
  addRuinedWallRun(ctx, nwX, nwY - 1.3, nwX, cy + 0.4, 1.0, 2.0, 3.3, true, rand);
  addRubblePile(ctx, nwX, cy - 0.7, 6, 1.5, rand);

  // Short broken southern gate stub on the east side (wide open entrance from SW).
  addRuinedWallRun(ctx, seX - 0.5, seY, cx + 2.2, seY, 0.95, 1.3, 2.4, true, rand);
  addRubblePile(ctx, cx + 1.4, seY, 5, 1.3, rand);
  addRubblePile(ctx, swX + 0.8, swY + 0.6, 5, 1.4, rand);

  // Tower 1 (NW): Partial cylindrical watchtower with snapped uneven parapet top.
  const t1H = 4.9;
  const t1Base = trackGeo(ctx, new THREE.CylinderGeometry(1.72, 1.92, 1.1, 10));
  addSeatedMesh(ctx, t1Base, ctx.stoneDarkMat, nwX, nwY, 0.55);
  const t1Shaft = trackGeo(ctx, new THREE.CylinderGeometry(1.48, 1.66, t1H, 10));
  addSeatedMesh(ctx, t1Shaft, ctx.stoneWallMat, nwX, nwY, t1H * 0.5 + 0.1);
  // Broken toothed parapet ring (leaving a jagged snapped breach facing SE).
  for (let m = 0; m < 6; m++) {
    const ang = (m / 6) * Math.PI * 2;
    if (m === 4 || m === 5) continue; // snapped missing rim section
    const mh = 0.55 + (m % 2) * 0.35;
    const mx = nwX + Math.cos(ang) * 1.32;
    const my = nwY + Math.sin(ang) * 1.32;
    const mGeo = trackGeo(ctx, new THREE.BoxGeometry(0.68, mh, 0.42));
    addSeatedMesh(ctx, mGeo, ctx.stoneTrimMat, mx, my, t1H + mh * 0.45, -ang + Math.PI * 0.5);
  }
  ctx.colliders.push({ x: nwX, y: nwY, radius: 1.85 });
  ctx.grassExclusions.push({ x: nwX, y: nwY, radius: 2.25 });
  ctx.grassDarkSpots.push({ x: nwX, y: nwY, radius: 4.2, strength: 0.52 });

  // Tower 2 (NE): Partial square corner bastion with diagonally collapsed top.
  const t2H = 4.2;
  const t2Plinth = trackGeo(ctx, new THREE.BoxGeometry(2.85, 0.9, 2.85));
  addSeatedMesh(ctx, t2Plinth, ctx.stoneDarkMat, neX, neY, 0.45, 0.08);
  const t2Lower = trackGeo(ctx, new THREE.BoxGeometry(2.55, t2H * 0.68, 2.55));
  addSeatedMesh(ctx, t2Lower, ctx.stoneWallMat, neX, neY, t2H * 0.34 + 0.12, 0.08);
  // Surviving half-upper bastion corner (creating an unmistakably broken silhouette).
  const t2Upper = trackGeo(ctx, new THREE.BoxGeometry(1.45, t2H * 0.48, 2.35));
  addSeatedMesh(ctx, t2Upper, ctx.stoneTrimMat, neX + 0.42, neY + 0.1, t2H * 0.78, 0.08);
  addRubblePile(ctx, neX - 1.4, neY - 1.2, 5, 1.2, rand);
  ctx.colliders.push({ x: neX, y: neY, radius: 1.65 });
  ctx.grassExclusions.push({ x: neX, y: neY, radius: 2.05 });
  ctx.grassDarkSpots.push({ x: neX, y: neY, radius: 3.8, strength: 0.48 });
}

/**
 * Kit 2 — `kind: 'wreck'` (Wrecked House Foundation):
 * Low knee-high broken stone foundation walls (0.65..1.15 units) with open collapsed corners,
 * one surviving tall weathered chimney stack + broken doorway arch for silhouette contrast,
 * plus fallen timber beams and scattered rubble inside the open shell.
 */
function buildWreckRuin(ctx: RuinBuildCtx, pad: RuinPad, rand: () => number): void {
  const cx = pad.x;
  const cy = pad.z;
  const halfW = Math.max(3.1, pad.radius * 0.64);
  const halfD = Math.max(2.6, pad.radius * 0.54);

  // Low knee-high stone perimeter walls with open collapsed NW & SE corners.
  // North low wall (partial).
  addRuinedWallRun(ctx, cx - halfW + 1.2, cy + halfD, cx + halfW, cy + halfD, 0.58, 0.65, 1.15, false, rand);
  // East low wall (partial).
  addRuinedWallRun(ctx, cx + halfW, cy + halfD, cx + halfW, cy - halfD + 1.4, 0.58, 0.62, 1.05, false, rand);
  // South low wall with doorway opening in center.
  addRuinedWallRun(ctx, cx - halfW, cy - halfD, cx - 1.05, cy - halfD, 0.56, 0.60, 0.98, false, rand);
  addRuinedWallRun(ctx, cx + 1.15, cy - halfD, cx + halfW - 1.1, cy - halfD, 0.56, 0.58, 0.92, false, rand);
  // West low wall (partial southern stretch).
  addRuinedWallRun(ctx, cx - halfW, cy - halfD, cx - halfW, cy + 0.5, 0.58, 0.68, 1.12, false, rand);

  // Surviving weathered stone chimney stack on the north-east wall for strong vertical silhouette.
  const chX = cx + halfW - 0.25;
  const chY = cy + halfD - 0.15;
  const hearthBase = trackGeo(ctx, new THREE.BoxGeometry(1.55, 1.65, 1.28));
  addSeatedMesh(ctx, hearthBase, ctx.stoneDarkMat, chX, chY, 0.82, 0.05);
  const flueShaft = trackGeo(ctx, new THREE.BoxGeometry(1.06, 2.45, 0.95));
  addSeatedMesh(ctx, flueShaft, ctx.stoneWallMat, chX, chY, 2.55, 0.05);
  const chimneyCap = trackGeo(ctx, new THREE.BoxGeometry(1.24, 0.34, 1.12));
  addSeatedMesh(ctx, chimneyCap, ctx.stoneTrimMat, chX, chY, 3.88, 0.05, 0.04, -0.06);
  ctx.colliders.push({ x: chX, y: chY, radius: 0.92 });
  ctx.grassExclusions.push({ x: chX, y: chY, radius: 1.25 });
  ctx.grassDarkSpots.push({ x: chX, y: chY, radius: 2.8, strength: 0.48 });

  // Broken stone doorway jamb & fractured lintel on the south entrance.
  const jambL = trackGeo(ctx, new THREE.BoxGeometry(0.46, 2.25, 0.58));
  addSeatedMesh(ctx, jambL, ctx.stoneTrimMat, cx - 1.05, cy - halfD, 1.12);
  const jambR = trackGeo(ctx, new THREE.BoxGeometry(0.46, 1.68, 0.58));
  addSeatedMesh(ctx, jambR, ctx.stoneWallMat, cx + 1.12, cy - halfD, 0.84);
  const brokenLintel = trackGeo(ctx, new THREE.BoxGeometry(1.35, 0.34, 0.62));
  addSeatedMesh(ctx, brokenLintel, ctx.stoneTrimMat, cx - 0.52, cy - halfD, 2.15, 0.04, 0.0, -0.22);
  ctx.colliders.push({ x: cx - 1.05, y: cy - halfD, radius: 0.45 });
  ctx.colliders.push({ x: cx + 1.12, y: cy - halfD, radius: 0.45 });

  // Fallen charred timber beams resting across the collapsed NW corner (walkable/low).
  const beamGeo = trackGeo(ctx, new THREE.BoxGeometry(2.85, 0.22, 0.24));
  addSeatedMesh(ctx, beamGeo, ctx.timberMat, cx - 1.1, cy + 0.9, 0.34, 0.58, 0.06, -0.14);
  addSeatedMesh(ctx, beamGeo, ctx.timberMat, cx + 0.95, cy + 0.55, 0.26, -0.78, -0.04, 0.08);
  const shortBeamGeo = trackGeo(ctx, new THREE.BoxGeometry(1.85, 0.20, 0.22));
  addSeatedMesh(ctx, shortBeamGeo, ctx.timberMat, cx - 1.85, cy - 0.65, 0.22, 1.12, 0.04, -0.06);

  // Scattered rubble at the collapsed corners (keeping the interior open for grass & flowers).
  addRubblePile(ctx, cx - halfW + 0.4, cy + halfD - 0.3, 5, 1.2, rand);
  addRubblePile(ctx, cx + halfW - 0.4, cy - halfD + 0.4, 5, 1.2, rand);
}

/**
 * Kit 3 — `kind: 'pillars'` (Broken Pillar Colonnade / Waystones):
 * Loose arc of 5-6 fluted/chiseled stone columns at varying snapped heights (1.2..3.6 units),
 * plus 2 toppled column drums resting half-buried in the meadow grass.
 */
function buildPillarsRuin(ctx: RuinBuildCtx, pad: RuinPad, rand: () => number): void {
  const cx = pad.x;
  const cy = pad.z;
  const arcR = Math.max(2.9, pad.radius * 0.66);
  const pillarCount = 6;
  const baseAngle = rand() * Math.PI * 2;
  const arcSpan = Math.PI * 1.45; // open arc so the player & grass flow freely through

  for (let i = 0; i < pillarCount; i++) {
    const t = i / (pillarCount - 1);
    const ang = baseAngle + t * arcSpan + (rand() - 0.5) * 0.12;
    const px = cx + Math.cos(ang) * arcR;
    const py = cy + Math.sin(ang) * arcR;
    const colH = 1.25 + rand() * 2.35;

    // Square weathered plinth base.
    const plinth = trackGeo(ctx, new THREE.BoxGeometry(1.06, 0.42, 1.06));
    addSeatedMesh(ctx, plinth, ctx.stoneDarkMat, px, py, 0.21, ang);

    // 8-sided fluted stone column shaft.
    const shaft = trackGeo(ctx, new THREE.CylinderGeometry(0.36, 0.42, colH, 8));
    addSeatedMesh(ctx, shaft, i % 2 === 0 ? ctx.stoneWallMat : ctx.stoneTrimMat, px, py, 0.38 + colH * 0.5, ang);

    // Chipped / snapped diagonal crown stone on taller columns.
    if (colH > 2.2) {
      const cap = trackGeo(ctx, new THREE.CylinderGeometry(0.46, 0.38, 0.32, 8));
      addSeatedMesh(
        ctx,
        cap,
        ctx.stoneTrimMat,
        px,
        py,
        0.38 + colH + 0.12,
        ang,
        (rand() - 0.5) * 0.18,
        (rand() - 0.5) * 0.18,
      );
    }

    ctx.colliders.push({ x: px, y: py, radius: 0.58 });
    ctx.grassExclusions.push({ x: px, y: py, radius: 0.78 });
    ctx.grassDarkSpots.push({ x: px, y: py, radius: 2.1, strength: 0.38 });
  }

  // 2 toppled column drums resting half-buried in the grass beside snapped pedestals.
  for (let f = 0; f < 2; f++) {
    const ang = baseAngle + arcSpan + 0.45 + f * 0.95;
    const fx = cx + Math.cos(ang) * (arcR * 0.84);
    const fy = cy + Math.sin(ang) * (arcR * 0.84);
    const drumLen = 1.65 + rand() * 0.75;
    const drum = trackGeo(ctx, new THREE.CylinderGeometry(0.36, 0.38, drumLen, 8));
    addSeatedMesh(
      ctx,
      drum,
      ctx.stoneWallMat,
      fx,
      fy,
      0.24,
      ang + 0.4,
      Math.PI * 0.5 + (rand() - 0.5) * 0.12,
      (rand() - 0.5) * 0.14,
    );
    ctx.grassExclusions.push({ x: fx, y: fy, radius: 0.75 });
  }
}

/** Build instanced sculpted rock batches for riverBoulders, bankStones, and hillOutcrops. */
function buildInstancedStones(
  ctx: RuinBuildCtx,
  riverBoulders: readonly StonePlacement[],
  bankStones: readonly StonePlacement[],
  hillOutcrops: readonly StonePlacement[],
  wetBoulderMat: THREE.MeshStandardMaterial,
  mossRockMat: THREE.MeshStandardMaterial,
  rockGeos: readonly THREE.BufferGeometry[],
): void {
  const dummy = new THREE.Object3D();

  // Group instances into [variant 0..2] for wet river stones and mossy/dry stones.
  const wetBuckets: THREE.Matrix4[][] = [[], [], []];
  const dryBuckets: THREE.Matrix4[][] = [[], [], []];

  // 1. River boulders: seat so tops break y = 0.0 by 0.25..0.90 units with dark wet submerged bases.
  for (let i = 0; i < riverBoulders.length; i++) {
    const b = riverBoulders[i];
    const variant = i % rockGeos.length;
    const bedY = Math.min(-0.25, ctx.terrain.getHeightAt(b.x, b.z));
    const peekAboveWater = clamp(0.24 + (b.radius - 0.55) * 0.72, 0.25, 0.90);
    const bottomY = bedY - 0.28;
    const totalH = Math.max(0.55, peekAboveWater - bottomY);
    const centerY = bottomY + totalH * 0.5;

    dummy.position.set(b.x, centerY, -b.z);
    dummy.rotation.set(
      ((i * 17) % 11 - 5) * 0.035,
      b.rotY,
      ((i * 23) % 11 - 5) * 0.035,
    );
    dummy.scale.set(b.radius * 1.05, totalH, b.radius * 0.95);
    dummy.updateMatrix();
    wetBuckets[variant].push(dummy.matrix.clone());

    if (b.radius >= 0.85) {
      ctx.colliders.push({ x: b.x, y: b.z, radius: b.radius * 0.92 });
    }
  }

  // 2. Dynamic bank stones: half-submerged along the shoreline (-0.18..+0.28).
  for (let i = 0; i < bankStones.length; i++) {
    const s = bankStones[i];
    const variant = (i + 1) % rockGeos.length;
    const groundY = ctx.terrain.getHeightAt(s.x, s.z);
    const isWet = groundY <= 0.14;

    dummy.position.set(s.x, groundY + s.height * 0.14, -s.z);
    dummy.rotation.set(
      ((i * 13) % 9 - 4) * 0.05,
      s.rotY,
      ((i * 29) % 9 - 4) * 0.05,
    );
    dummy.scale.set(s.radius * 1.08, Math.max(0.24, s.height * 1.15), s.radius * 0.92);
    dummy.updateMatrix();
    (isWet ? wetBuckets : dryBuckets)[variant].push(dummy.matrix.clone());
  }

  // 3. Hillside rock outcrops: dark angled mossy rock ledges on slopes > 11 deg.
  for (let i = 0; i < hillOutcrops.length; i++) {
    const o = hillOutcrops[i];
    const variant = (i + 2) % rockGeos.length;
    const groundY = ctx.terrain.getHeightAt(o.x, o.z);

    dummy.position.set(o.x, groundY + o.height * 0.16 - 0.12, -o.z);
    dummy.rotation.set(0.18, o.rotY, -0.14);
    dummy.scale.set(o.radius * 1.18, o.height * 1.22, o.radius * 0.88);
    dummy.updateMatrix();
    dryBuckets[variant].push(dummy.matrix.clone());

    if (o.radius >= 0.85) {
      ctx.colliders.push({ x: o.x, y: o.z, radius: o.radius * 0.88 });
    }
    ctx.grassExclusions.push({ x: o.x, y: o.z, radius: o.radius * 0.82 });
    ctx.grassDarkSpots.push({ x: o.x, y: o.z, radius: o.radius * 1.8, strength: 0.38 });
  }

  const emitBatches = (buckets: THREE.Matrix4[][], mat: THREE.MeshStandardMaterial): void => {
    for (let v = 0; v < rockGeos.length; v++) {
      const list = buckets[v];
      if (list.length === 0) continue;
      const inst = new THREE.InstancedMesh(rockGeos[v], mat, list.length);
      inst.castShadow = true;
      inst.receiveShadow = true;
      inst.frustumCulled = false;
      for (let i = 0; i < list.length; i++) {
        inst.setMatrixAt(i, list[i]);
      }
      inst.instanceMatrix.needsUpdate = true;
      ctx.root.add(inst);
    }
  };

  emitBatches(wetBuckets, wetBoulderMat);
  emitBatches(dryBuckets, mossRockMat);
}

/** Render weathered trailside standing broken columns and half-buried fallen pillars. */
function buildRoadPillars(ctx: RuinBuildCtx, roadPillars: readonly RoadPillarPlacement[]): void {
  const plinthGeo = trackGeo(ctx, new THREE.BoxGeometry(0.84, 0.36, 0.84));
  const unitShaftGeo = trackGeo(ctx, new THREE.CylinderGeometry(0.28, 0.33, 1.0, 8));

  for (let i = 0; i < roadPillars.length; i++) {
    const p = roadPillars[i];
    if (p.fallen) {
      addSeatedMesh(
        ctx,
        unitShaftGeo,
        i % 2 === 0 ? ctx.stoneWallMat : ctx.stoneDarkMat,
        p.x,
        p.z,
        0.24,
        p.rotY,
        Math.PI * 0.5 + 0.06,
        0.04,
        1.0,
        p.brokenHeight,
        1.0,
      );
      ctx.grassExclusions.push({ x: p.x, y: p.z, radius: 0.65 });
    } else {
      addSeatedMesh(ctx, plinthGeo, ctx.stoneDarkMat, p.x, p.z, 0.18, p.rotY);
      addSeatedMesh(
        ctx,
        unitShaftGeo,
        i % 2 === 0 ? ctx.stoneTrimMat : ctx.stoneWallMat,
        p.x,
        p.z,
        0.32 + p.brokenHeight * 0.5,
        p.rotY,
        0.03,
        -0.02,
        1.0,
        p.brokenHeight,
        1.0,
      );
      ctx.colliders.push({ x: p.x, y: p.z, radius: 0.46 });
      ctx.grassExclusions.push({ x: p.x, y: p.z, radius: 0.68 });
      ctx.grassDarkSpots.push({ x: p.x, y: p.z, radius: 1.7, strength: 0.34 });
    }
  }
}

/**
 * Construct all Level 1 modular ruins (`keep`, `wreck`, `pillars`) and natural sculpted
 * stones (`riverBoulders`, `bankStones`, `hillOutcrops`, `roadPillars`) with V2.2
 * normal-mapped stone/rock relief, exact 2D colliders, and fine-grained grass exclusions.
 */
export function buildLevel1ProceduralStructures(
  world: GeneratedLevel1World,
  terrain: TerrainGrid,
): ProceduralWorldBuildResult {
  const root = new THREE.Group();
  root.name = 'level1_procedural_ruins_and_rocks';

  const stoneWallMat = createPatchedMaterial(0x5e6975, 'stone', 1.2, 0.86, 0.04);
  const stoneDarkMat = createPatchedMaterial(0x36404a, 'stone', 1.25, 0.90, 0.03);
  const stoneTrimMat = createPatchedMaterial(0x8895a3, 'stone', 1.05, 0.78, 0.05);
  const rubbleMat = createPatchedMaterial(0x46515c, 'rock', 1.25, 0.92, 0.03);
  const mossRockMat = createPatchedMaterial(0x2f3e38, 'rock', 1.30, 0.88, 0.04);
  const wetBoulderMat = createPatchedMaterial(0x313e4b, 'rock', 1.22, 0.52, 0.14);
  const timberMat = createPatchedMaterial(0x412f22, 'bark', 1.15, 0.92, 0.02);

  const materials = [
    stoneWallMat,
    stoneDarkMat,
    stoneTrimMat,
    rubbleMat,
    mossRockMat,
    wetBoulderMat,
    timberMat,
  ];

  const rockGeos = [
    createSculptedRockGeometry(world.config.seed + 11, 1, 0.62, 1.08, 0.94),
    createSculptedRockGeometry(world.config.seed + 29, 1, 0.56, 0.92, 1.12),
    createSculptedRockGeometry(world.config.seed + 47, 0, 0.58, 1.16, 0.88),
  ];

  const ctx: RuinBuildCtx = {
    root,
    terrain,
    geometries: [...rockGeos],
    mergedBuckets: new Map(),
    colliders: [],
    grassExclusions: [],
    grassDarkSpots: [],
    stoneWallMat,
    stoneDarkMat,
    stoneTrimMat,
    rubbleMat,
    timberMat,
    rubbleRockGeo: rockGeos[2],
  };

  const rand = createMulberry32(world.config.seed ^ 0x7f4a7c15);

  // 1. Modular Ruin Kits on every reserved RuinPad.
  for (let i = 0; i < world.ruinPads.length; i++) {
    const pad = world.ruinPads[i];
    if (pad.kind === 'keep') {
      buildKeepRuin(ctx, pad, rand);
    } else if (pad.kind === 'wreck') {
      buildWreckRuin(ctx, pad, rand);
    } else {
      buildPillarsRuin(ctx, pad, rand);
    }
  }

  // 2. Sculpted instanced river boulders, dynamic bank stones, and hillside rock outcrops.
  buildInstancedStones(
    ctx,
    world.riverBoulders,
    world.bankStones,
    world.hillOutcrops,
    wetBoulderMat,
    mossRockMat,
    rockGeos,
  );

  // 3. Trailside broken stone columns & half-buried fallen pillars.
  buildRoadPillars(ctx, world.roadPillars);

  // 4. Merge all static ruin & road-pillar pieces by material into <= 5 batched draw calls
  //    (eliminates ~150+ individual meshes across 9 render passes per frame).
  for (const [mat, bucket] of ctx.mergedBuckets.entries()) {
    if (bucket.length === 0) continue;
    const merged = mergeGeometries(bucket, false);
    for (let i = 0; i < bucket.length; i++) bucket[i].dispose();
    if (!merged) continue;
    merged.computeBoundingSphere();
    ctx.geometries.push(merged);
    const mesh = new THREE.Mesh(merged, mat);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    root.add(mesh);
  }
  ctx.mergedBuckets.clear();

  const dispose = (): void => {
    untrackV2Materials(root);
    root.traverse((node) => {
      if (node instanceof THREE.InstancedMesh) {
        node.dispose();
      }
    });
    for (let i = 0; i < ctx.geometries.length; i++) {
      ctx.geometries[i].dispose();
    }
    for (let i = 0; i < materials.length; i++) {
      materials[i].dispose();
    }
    root.clear();
  };

  return {
    root,
    colliders: ctx.colliders,
    grassExclusions: ctx.grassExclusions,
    grassDarkSpots: ctx.grassDarkSpots,
    dispose,
  };
}
