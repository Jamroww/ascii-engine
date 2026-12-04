import * as THREE from 'three';
import type { FrameContext, IRenderLayer } from '../core/types';
import type { TerrainGrid } from '../core/TerrainGrid';
import { AssetRegistry } from '../data/AssetRegistry';
import type { ColliderSpec, EntityKind } from '../data/levelTypes';
import type { GeneratedLevel1World } from '../world/ProceduralWorldGen';
import { setLightShrinePurified as applyShrinePurified } from './Progression';
import { disposeModelTree, setCastShadow, setReceiveShadow } from './modelUtils';
import { applyV2SurfacePatch, type ProceduralNormalKind } from './ProceduralNormals';
import {
  buildLevel1ProceduralStructures,
  type ProceduralWorldBuildResult,
} from './RuinsAndRocks';

/** Fixed reusable pool of warm/toxic point lights shared by the whole world. */
const POOL_SIZE = 6;
/** Maximum emissive light points sampled per placed model. */
const MAX_SOURCES_PER_ENTRY = 6;

/** A single placed 3D model ready for the world layer. */
export interface WorldModelPlacement {
  id: string;
  kind: EntityKind;
  assetId: string;
  purified: boolean;
  x: number;
  y: number;
  /** Seated vertical world elevation (defaults to 0 on flat terrains). */
  elevation?: number;
  radius: number;
  /** Y-axis rotation in radians (custom PNG assets; 0 for native models). */
  rotation?: number;
  colliders?: ColliderSpec[];
}

/** A world-space emissive light point sampled from a model's glowing parts. */
interface LightSource {
  x: number;
  y: number;
  /** Height above the ground plane. */
  h: number;
  color: THREE.Color;
  intensity: number;
  distance: number;
}

interface WorldModelEntry {
  placement: WorldModelPlacement;
  model: THREE.Group;
  sources: LightSource[];
  absorbed: boolean;
}

/**
 * Instantiates real 3D `THREE.Group` models (buildings, NPCs, poison nodes and
 * light shrines, plus curated hero props) directly in the world scene at
 * `(x, 0, -y)`. Instead of spawning a light per emissive part, a fixed pool of
 * 6 `THREE.PointLight`s is reassigned each frame to the 6 closest active light
 * sources to the player, so the lighting budget never scales with the map.
 */
export class WorldModelsLayer implements IRenderLayer {
  public readonly object3D = new THREE.Group();

  private entries: WorldModelEntry[] = [];
  private readonly npcModelsCache: THREE.Object3D[] = [];
  private proceduralBuild: ProceduralWorldBuildResult | null = null;
  private highlightId: string | null = null;
  private structureTintHex: string | null = null;

  private readonly pool: THREE.PointLight[] = [];
  private readonly poolIntensity: number[] = [];
  private readonly poolOwners: Array<LightSource | null> = [];
  // Pre-allocated top-POOL_SIZE light selection buffers (zero per-frame allocations).
  private readonly topSources: Array<LightSource | null> = Array.from({ length: POOL_SIZE }, () => null);
  private readonly topFactors = new Float64Array(POOL_SIZE);
  private readonly topDistSq = new Float64Array(POOL_SIZE);
  private readonly topClaimed = new Uint8Array(POOL_SIZE);

  constructor(
    placements: WorldModelPlacement[],
    proceduralWorld: GeneratedLevel1World | null = null,
    terrain: TerrainGrid | null = null,
  ) {
    this.object3D.userData.isWorldReflection = true;

    for (let i = 0; i < POOL_SIZE; i++) {
      const light = new THREE.PointLight(0xff9900, 0, 5.5, 2);
      // Always visible so the WebGL point-light count (and therefore the shader
      // program) stays constant; unused slots simply fade to intensity 0.
      light.visible = true;
      light.castShadow = false;
      this.pool.push(light);
      this.poolIntensity.push(0);
      this.poolOwners.push(null);
      this.object3D.add(light);
    }

    this.rebuild(placements, proceduralWorld, terrain);
  }

  /** Rebuild every placed model + optional Level 1 procedural ruins & stones. */
  public rebuild(
    placements: WorldModelPlacement[],
    proceduralWorld: GeneratedLevel1World | null = null,
    terrain: TerrainGrid | null = null,
  ): void {
    this.disposeEntries();
    this.disposeProcedural();
    this.object3D.clear();
    this.entries = [];
    this.highlightId = null;

    // Re-add the light pool (it was cleared above) and reset slot ownership.
    for (let i = 0; i < this.pool.length; i++) {
      this.poolOwners[i] = null;
      this.poolIntensity[i] = 0;
      this.pool[i].intensity = 0;
      this.object3D.add(this.pool[i]);
    }

    this.npcModelsCache.length = 0;
    for (const placement of placements) {
      const entry = this.buildEntry(placement);
      this.entries.push(entry);
      this.object3D.add(entry.model);
      if (placement.kind === 'npc') {
        this.npcModelsCache.push(entry.model);
      }
    }

    if (proceduralWorld && terrain) {
      this.proceduralBuild = buildLevel1ProceduralStructures(proceduralWorld, terrain);
      this.object3D.add(this.proceduralBuild.root);
    }

    if (this.structureTintHex) this.applyStructureTint();
  }

  /** Colliders for every placed entity + intact ruin walls, towers, standing pillars, and large rocks. */
  public getColliders(): Array<{ x: number; y: number; radius: number }> {
    const colliders: Array<{ x: number; y: number; radius: number }> = [];
    for (const entry of this.entries) {
      const p = entry.placement;
      if (p.colliders && p.colliders.length > 0) {
        for (const c of p.colliders) {
          colliders.push({ x: p.x + c.offsetX, y: p.y + c.offsetY, radius: c.radius });
        }
      } else if (p.radius > 0) {
        colliders.push({ x: p.x, y: p.y, radius: p.radius });
      }
    }
    if (this.proceduralBuild) {
      for (const c of this.proceduralBuild.colliders) {
        colliders.push(c);
      }
    }
    return colliders;
  }

  /** Fine-grained solid-piece grass exclusions (walls, towers, rubble mounds; open courtyards stay grassy). */
  public getProceduralGrassExclusions(): Array<{ x: number; y: number; radius: number }> {
    return this.proceduralBuild?.grassExclusions ?? [];
  }

  /** Shadow dark-spots under procedural ruin walls, towers, outcrops, and standing pillars. */
  public getProceduralGrassDarkSpots(): Array<{ x: number; y: number; radius: number; strength: number }> {
    return this.proceduralBuild?.grassDarkSpots ?? [];
  }

  /** Swap a shrine between dormant cold stone and purified warm gold. */
  public setLightShrinePurified(id: string, purified: boolean): void {
    const entry = this.entries.find((e) => e.placement.id === id);
    if (!entry || entry.placement.purified === purified) return;

    entry.placement.purified = purified;
    applyShrinePurified(entry.model, purified);
    // Re-sample the emissive points so the pooled light picks up the warm-gold
    // purified glow instead of the dormant cold-stone colour.
    entry.sources = collectEmissiveSources(entry.model, MAX_SOURCES_PER_ENTRY);
  }

  /** Dim + desaturate a poison node so it clearly reads as spent/absorbed. */
  public setPoisonNodeAbsorbed(id: string, absorbed: boolean): void {
    const entry = this.entries.find((e) => e.placement.id === id);
    if (!entry) return;
    entry.absorbed = absorbed;

    entry.model.traverse((node) => {
      if (!(node instanceof THREE.Mesh)) return;
      const mat = node.material;
      if (mat instanceof THREE.MeshStandardMaterial && node.userData.isEmissive) {
        mat.emissiveIntensity = absorbed ? 0.15 : 1.5;
      }
    });
  }

  /** Brighten the glow of the nearest in-range interactable (or clear it). */
  public setInteractableHighlight(entityId: string | null): void {
    this.highlightId = entityId;
  }

  /** NPC model roots (cached, zero per-frame allocations). */
  public getNpcModels(): readonly THREE.Object3D[] {
    return this.npcModelsCache;
  }

  /**
   * Palette Structure channel: multiply each non-emissive structural albedo by a
   * tint, always re-derived from the cached original so live edits never stack.
   * Emissive windows / lanterns / shrine glows and the pooled PointLights are
   * never touched.
   */
  public setStructureTint(hex: string): void {
    this.structureTintHex = hex;
    this.applyStructureTint();
  }

  public update(ctx: FrameContext): void {
    const px = ctx.playerPos.x;
    const py = ctx.playerPos.y;
    const dt = ctx.dt > 0 ? ctx.dt : 1 / 60;

    // Zero-allocation insertion of the closest POOL_SIZE emissive light sources.
    let topCount = 0;
    const topSources = this.topSources;
    const topFactors = this.topFactors;
    const topDistSq = this.topDistSq;

    for (let eIdx = 0; eIdx < this.entries.length; eIdx++) {
      const entry = this.entries[eIdx];
      const sources = entry.sources;
      if (sources.length === 0) continue;

      const p = entry.placement;
      let factor = 1;
      if (p.kind === 'node' && !entry.absorbed) {
        factor *= 0.8 + 0.2 * Math.sin(ctx.elapsed * 2.5 + p.x * 1.1);
      } else if (p.kind === 'shrine' && p.purified) {
        factor *= 0.92 + 0.08 * Math.sin(ctx.elapsed * 2.2);
      } else if (p.kind === 'npc') {
        factor *= 0.94 + 0.06 * Math.sin(ctx.elapsed * 3.1 + p.y * 0.7);
      }
      if (this.highlightId === p.id) factor *= 1.6;

      for (let sIdx = 0; sIdx < sources.length; sIdx++) {
        const source = sources[sIdx];
        const dx = source.x - px;
        const dy = source.y - py;
        const dSq = dx * dx + dy * dy;

        if (topCount < POOL_SIZE) {
          let pos = topCount;
          while (pos > 0 && dSq < topDistSq[pos - 1]) {
            topSources[pos] = topSources[pos - 1];
            topFactors[pos] = topFactors[pos - 1];
            topDistSq[pos] = topDistSq[pos - 1];
            pos--;
          }
          topSources[pos] = source;
          topFactors[pos] = factor;
          topDistSq[pos] = dSq;
          topCount++;
        } else if (dSq < topDistSq[POOL_SIZE - 1]) {
          let pos = POOL_SIZE - 1;
          while (pos > 0 && dSq < topDistSq[pos - 1]) {
            topSources[pos] = topSources[pos - 1];
            topFactors[pos] = topFactors[pos - 1];
            topDistSq[pos] = topDistSq[pos - 1];
            pos--;
          }
          topSources[pos] = source;
          topFactors[pos] = factor;
          topDistSq[pos] = dSq;
        }
      }
    }

    // Keep persistent slot assignments for sources that remain in the active set.
    const topClaimed = this.topClaimed;
    for (let i = 0; i < POOL_SIZE; i++) topClaimed[i] = 0;

    for (let i = 0; i < POOL_SIZE; i++) {
      const owner = this.poolOwners[i];
      if (!owner) continue;
      let matchIdx = -1;
      for (let t = 0; t < topCount; t++) {
        if (topSources[t] === owner) {
          matchIdx = t;
          break;
        }
      }
      if (matchIdx >= 0) {
        topClaimed[matchIdx] = 1;
      } else {
        this.poolOwners[i] = null;
      }
    }

    let nextUnclaimed = 0;
    const fadeK = 1 - Math.exp(-8 * dt);

    for (let i = 0; i < POOL_SIZE; i++) {
      const light = this.pool[i];
      let owner = this.poolOwners[i];
      let topIdx = -1;

      if (owner) {
        for (let t = 0; t < topCount; t++) {
          if (topSources[t] === owner) {
            topIdx = t;
            break;
          }
        }
      } else {
        while (nextUnclaimed < topCount && topClaimed[nextUnclaimed] === 1) {
          nextUnclaimed++;
        }
        if (nextUnclaimed < topCount) {
          topIdx = nextUnclaimed;
          topClaimed[topIdx] = 1;
          owner = topSources[topIdx];
          this.poolOwners[i] = owner;
          this.poolIntensity[i] = 0;
          if (owner) {
            light.color.copy(owner.color);
            light.distance = owner.distance;
            light.position.set(owner.x, owner.h, -owner.y);
          }
        }
      }

      const target = topIdx >= 0 && owner ? owner.intensity * topFactors[topIdx] : 0;
      this.poolIntensity[i] += (target - this.poolIntensity[i]) * fadeK;

      if (topIdx >= 0 && owner) {
        light.color.copy(owner.color);
        light.distance = owner.distance;
        light.position.set(owner.x, owner.h, -owner.y);
      }

      light.intensity = this.poolIntensity[i];
    }

    // Gentle wind sway for models exposing a `swayGroup` (the great tree).
    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i];
      const sway = entry.model.userData.swayGroup as THREE.Group | undefined;
      if (!sway) continue;
      const amp = (entry.model.userData.swayAmp as number | undefined) ?? 0.03;
      const speed = (entry.model.userData.swaySpeed as number | undefined) ?? 0.7;
      sway.rotation.z = Math.sin(ctx.elapsed * speed) * amp;
      sway.rotation.x = Math.cos(ctx.elapsed * speed * 0.8) * amp * 0.5;
    }
  }

  public dispose(): void {
    this.disposeEntries();
    this.disposeProcedural();
    for (const light of this.pool) light.dispose();
    this.object3D.clear();
  }

  // --- Internal -------------------------------------------------------------

  private buildEntry(placement: WorldModelPlacement): WorldModelEntry {
    const model = AssetRegistry.getModel(placement.assetId, placement.purified);
    model.position.set(placement.x, placement.elevation ?? 0, -placement.y);
    model.rotation.y = placement.rotation ?? 0;
    setCastShadow(model, true);
    setReceiveShadow(model, true);
    liftWorldModelMaterials(model, placement.kind, placement.assetId);
    cacheStructuralBaseColors(model);

    return {
      placement,
      model,
      sources: collectEmissiveSources(model, MAX_SOURCES_PER_ENTRY),
      absorbed: false,
    };
  }

  private applyStructureTint(): void {
    if (!this.structureTintHex) return;
    const tint = new THREE.Color(this.structureTintHex);
    const applyOnRoot = (root: THREE.Object3D): void => {
      root.traverse((node) => {
        if (!(node instanceof THREE.Mesh)) return;
        const mat = node.material;
        if (!(mat instanceof THREE.MeshStandardMaterial)) return;
        if (isStructuralEmissive(mat, node)) return;
        const base = mat.userData.baseColor as THREE.Color | undefined;
        if (!base) return;
        mat.color.copy(base).multiply(tint);
      });
    };
    for (const entry of this.entries) {
      applyOnRoot(entry.model);
    }
    if (this.proceduralBuild) {
      applyOnRoot(this.proceduralBuild.root);
    }
  }

  private disposeEntries(): void {
    for (const entry of this.entries) {
      disposeModelTree(entry.model);
    }
    this.entries = [];
  }

  private disposeProcedural(): void {
    if (this.proceduralBuild) {
      this.proceduralBuild.dispose();
      this.proceduralBuild = null;
    }
  }
}

/** World-space emissive light points sampled from a model's `userData.isEmissive` meshes. */
function collectEmissiveSources(model: THREE.Group, maxCount: number): LightSource[] {
  model.updateMatrixWorld(true);
  const world = new THREE.Vector3();
  const out: LightSource[] = [];

  model.traverse((node) => {
    if (out.length >= maxCount) return;
    if (!(node instanceof THREE.Mesh) || !node.userData.isEmissive) return;
    const mat = node.material;
    if (!(mat instanceof THREE.MeshStandardMaterial)) return;

    node.getWorldPosition(world);
    const color = mat.emissive.getHex() !== 0x000000 ? mat.emissive : mat.color;
    out.push({
      x: world.x,
      y: -world.z,
      h: world.y,
      color: color.clone(),
      intensity: 1.4,
      distance: 5.5,
    });
  });

  return out;
}

/**
 * Give world-model surfaces clean directional contrast. Non-emissive materials
 * get no flat ambient lift; instead only the already-bright stone / plaster /
 * roof-trim albedos are lifted moderately so moonlit roofs read silver-slate
 * while shaded walls and dark timber stay deep charcoal. Emissive cottage
 * windows and doorway lanterns are boosted to warm amber so they glow out of
 * the dark walls. Pitched roofs and tree canopies stop receiving shadows so
 * they cast crisp ground shadows without self-shadowing themselves black.
 */
const WOOD_ASSET_IDS = new Set<string>([
  'village_dock',
  'fishing_boat',
  'alley_barricade',
  'prop_drying_fish_rack',
  'prop_barrels_crates',
  'prop_corrupted_reeds',
  'great_sunset_tree',
]);

function chooseWorldNormalKind(kind: EntityKind, assetId: string): {
  normalKind: ProceduralNormalKind;
  normalScale: number;
} {
  if (kind === 'boulder') return { normalKind: 'rock', normalScale: 1.2 };
  if (kind === 'tree' || assetId === 'great_sunset_tree') {
    return { normalKind: 'bark', normalScale: 1.15 };
  }
  if (kind === 'npc') return { normalKind: 'armor', normalScale: 0.65 };
  if (WOOD_ASSET_IDS.has(assetId)) return { normalKind: 'bark', normalScale: 1.05 };
  return { normalKind: 'stone', normalScale: 1.15 };
}

function configureAntialiasedNormalMap(
  mat: THREE.MeshStandardMaterial | THREE.MeshPhongMaterial,
): void {
  const map = mat.normalMap;
  if (!map) return;
  map.minFilter = THREE.LinearMipmapLinearFilter;
  map.magFilter = THREE.LinearFilter;
  map.generateMipmaps = true;
  map.anisotropy = Math.max(map.anisotropy, 4);
  map.needsUpdate = true;
}

function applyWorldAssetTonalCompression(
  mat: THREE.MeshStandardMaterial | THREE.MeshPhongMaterial,
): void {
  const prevCompile = mat.onBeforeCompile;
  const prevKey = mat.customProgramCacheKey;
  mat.customProgramCacheKey = () => `${prevKey.call(mat)}|v22-asset-tonal-lod`;
  mat.onBeforeCompile = (shader, renderer) => {
    prevCompile.call(mat, shader, renderer);
    const tonalSnippet = `
      {
        vec3 assetCol = max(outgoingLight, vec3(0.0));
        // Lift minimum shadow/backside floor so dark asset surfaces never crush below ~0.16 tonemapped luma.
        vec3 baseTint = max(diffuseColor.rgb, vec3(0.14, 0.16, 0.18));
        vec3 shadowFloor = mix(vec3(0.0075, 0.0085, 0.0105), baseTint * 0.036, 0.45);
        assetCol = max(assetCol, shadowFloor);
        // Soft highlight shoulder + 0.72 linear luma cap to recover midtone ASCII detail and stop edge flicker.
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
        `${tonalSnippet}\n#include <opaque_fragment>`,
      );
    } else {
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <dithering_fragment>',
        `${tonalSnippet}\n#include <dithering_fragment>`,
      );
    }
  };
  mat.needsUpdate = true;
}

function liftWorldModelMaterials(model: THREE.Group, kind: EntityKind, assetId: string): void {
  const { normalKind, normalScale } = chooseWorldNormalKind(kind, assetId);
  const isNpc = kind === 'npc';

  model.traverse((node) => {
    if (!(node instanceof THREE.Mesh)) return;
    const mat = node.material;
    const geo = node.geometry;

    // Tree canopies (hero pine / oak foliage; never translucent great_sunset_tree overhead branches).
    const isTranslucentCanopy =
      node.userData.skipDepthPrepass === true ||
      (mat instanceof THREE.Material && mat.transparent && mat.opacity < 0.85);
    const canopy =
      !isTranslucentCanopy &&
      (geo instanceof THREE.ConeGeometry || geo instanceof THREE.DodecahedronGeometry) &&
      node.position.y > 1.0 &&
      (kind === 'tree' && assetId !== 'tree_wilted');

    // Pitched roof planes on cottages, boathouses and dock awnings.
    const pitchedRoof =
      geo instanceof THREE.BoxGeometry &&
      (Math.abs(node.rotation.x) > 0.25 || Math.abs(node.rotation.z) > 0.25);
    if (canopy || pitchedRoof) node.receiveShadow = false;

    if (mat instanceof THREE.MeshStandardMaterial) {
      if (node.userData.isEmissive) {
        // Warm amber windows / lanterns glow unmistakably out of dark walls.
        if (kind === 'building') {
          mat.emissive.setHex(0xffaa22);
          mat.emissiveIntensity = 3.2;
        }
      } else if (!isStructuralEmissive(mat, node) && !isTranslucentCanopy) {
        // Lift only the bright stone / plaster / roof-trim albedos; leave the
        // dark walls, timber and roof slate in deep shadow.
        const hsl = { h: 0, s: 0, l: 0 };
        mat.color.getHSL(hsl);
        if (hsl.l > 0.4) {
          mat.color.offsetHSL(0, -0.05, 0.1);
        }
        if (!isNpc) {
          mat.roughness = Math.max(mat.roughness, 0.62);
        }

        // Apply V2.2 procedural normal map + outer-edge darkening + sky-bounce backside fill
        // + decoupled player proximity aura (skipping all emissive & translucent meshes).
        applyV2SurfacePatch(mat, {
          normalKind,
          normalScale: canopy ? 0.78 : normalScale,
          isCharacter: isNpc,
          isTreeCanopy: canopy,
        });
        configureAntialiasedNormalMap(mat);
        if (!isNpc) {
          applyWorldAssetTonalCompression(mat);
        }
      }
    } else if (mat instanceof THREE.MeshPhongMaterial && !node.userData.isEmissive && !isTranslucentCanopy) {
      applyV2SurfacePatch(mat, {
        normalKind,
        normalScale,
        isCharacter: isNpc,
        isTreeCanopy: false,
      });
      configureAntialiasedNormalMap(mat);
      if (!isNpc) {
        applyWorldAssetTonalCompression(mat);
      }
    }
  });
}

/**
 * True for materials that read as emissive light (windows, lanterns, shrine
 * glows, braziers). The structure tint must never touch these so they stay
 * fully independent of the palette's Structure channel. Non-emissive materials
 * (black emissive) are always eligible, regardless of the default intensity 1.0.
 */
function isStructuralEmissive(mat: THREE.MeshStandardMaterial, node: THREE.Mesh): boolean {
  if (node.userData.isEmissive === true) return true;
  const e = mat.emissive;
  const emissiveBright = e.r > 0.01 || e.g > 0.01 || e.b > 0.01;
  if (!emissiveBright) return false;
  if (mat.emissiveIntensity > 0.5) return true;
  return e.r > 0.25 && e.g > 0.12 && e.r + e.g + e.b > 0.5;
}

/** Cache each non-emissive structural albedo so tints can be re-derived cleanly. */
function cacheStructuralBaseColors(model: THREE.Group): void {
  model.traverse((node) => {
    if (!(node instanceof THREE.Mesh)) return;
    const mat = node.material;
    if (!(mat instanceof THREE.MeshStandardMaterial)) return;
    if (isStructuralEmissive(mat, node)) return;
    mat.userData.baseColor = mat.color.clone();
  });
}
