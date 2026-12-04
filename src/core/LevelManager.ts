import * as THREE from 'three';
import { TerrainGrid } from './TerrainGrid';
import type { Engine } from './Engine';
import { GroundLayer } from '../rendering/GroundLayer';
import { GrassLayer } from '../rendering/GrassLayer';
import type { GrassDarkSpot, GrassExclusion } from '../rendering/GrassLayer';
import { WaterLayer } from '../rendering/WaterLayer';
import type { WaterLight, WaterRock } from '../rendering/WaterLayer';
import type { V2RenderConfig } from '../rendering/V2RenderConfig';
import { WeatherLayer } from '../rendering/WeatherLayer';
import { ForestLayer, generateRiversideForest } from '../rendering/ForestLayer';
import type { TreeKind, TreePlacement } from '../rendering/ForestLayer';
import { BuildingLayer } from '../rendering/BuildingLayer';
import type { BuildingPlacement } from '../rendering/BuildingLayer';
import { WorldModelsLayer } from '../rendering/WorldModelsLayer';
import type { WorldModelPlacement } from '../rendering/WorldModelsLayer';
import { AssetRegistry } from '../data/AssetRegistry';
import type { LevelData, PlacedEntity } from '../data/levelTypes';
import { getLevelTheme, clonePalette, hexToColor, type LevelTheme } from './LevelTheme';
import {
  DEFAULT_LEVEL1_GEN_CONFIG,
  generateLevel1World,
  type ExtraExclusionZone,
  type GeneratedLevel1World,
  type RuinPad,
} from '../world/ProceduralWorldGen';

/**
 * Owns the active level: its `LevelData`, `TerrainGrid`, and the world layers
 * (3D ground, grass, water, perimeter forest, legacy ASCII buildings, and the
 * unified real-3D model layer). It builds layers from serialized data and keeps
 * the CollisionSystem in sync with every placed entity.
 */
export class LevelManager {
  private data!: LevelData;
  private terrain!: TerrainGrid;
  private theme: LevelTheme = getLevelTheme('act1_harbor');
  private readonly engine: Engine;
  private level1World: GeneratedLevel1World | null = null;
  private interactableCache: PlacedEntity[] = [];

  /** Custom levels loaded via the Level Loader (selectable from the UI). */
  private readonly customLevels = new Map<string, LevelData>();

  private ground: GroundLayer | null = null;
  private grass: GrassLayer | null = null;
  private water: WaterLayer | null = null;
  private weather: WeatherLayer | null = null;
  private forest: ForestLayer | null = null;
  private building: BuildingLayer | null = null;
  private worldModels: WorldModelsLayer | null = null;

  private announcedOpening = false;

  constructor(engine: Engine) {
    this.engine = engine;
  }

  private static buildEntityTreeExclusions(entities: readonly PlacedEntity[]): ExtraExclusionZone[] {
    const out: ExtraExclusionZone[] = [];
    for (const e of entities) {
      if (e.kind === 'enemy' || e.kind === 'tree') continue;
      const radius =
        e.kind === 'building'
          ? 4.4
          : e.kind === 'npc'
            ? 2.8
            : e.kind === 'shrine' || e.kind === 'node'
              ? 3.0
              : 2.6;
      out.push({ x: e.x, y: e.y, radius });
    }
    return out;
  }

  public static createDefaultVillageLevel(): LevelData {
    // Intact houses/cottages are removed in Pass 2 and replaced by modular ruins
    // (`keep`, `wreck`, `pillars`) generated on the Level 1 RuinPads. Keep essential
    // interactive props, NPCs, progression shrines/nodes, and enemy encounters seated
    // cleanly on the natural hills & open ruin courtyards.
    const baseEntities: PlacedEntity[] = [
      // --- Zone 1: Wrecked foundation ambush (west of spawn along dirt trail) ---
      { id: 'enemy_alley_stalker_1', kind: 'enemy', assetId: 'blight_stalker', x: -12, y: -4, group: 'alley' },
      { id: 'enemy_alley_stalker_2', kind: 'enemy', assetId: 'blight_stalker', x: -16, y: 1, group: 'alley' },
      { id: 'enemy_alley_spitter_1', kind: 'enemy', assetId: 'spore_spitter', x: -10, y: 2, group: 'alley' },

      // --- Zone 2: Survivor clearing, broken colonnade & shrine (north-west) ---
      { id: 'prop_campfire', kind: 'prop', assetId: 'prop_campfire_ring', x: -27, y: 10 },
      { id: 'npc_ferryman', kind: 'npc', assetId: 'npc_ferryman', x: -25.5, y: 9.5 },
      { id: 'npc_lantern_keeper', kind: 'npc', assetId: 'npc_lantern_keeper', x: -28.8, y: 11 },
      { id: 'npc_elder', kind: 'npc', assetId: 'npc_elder', x: -27.5, y: 12.6 },
      { id: 'npc_herbalist', kind: 'npc', assetId: 'npc_herbalist', x: -25.5, y: 12.2 },

      { id: 'light_shrine', kind: 'shrine', assetId: 'light_shrine', x: -28, y: 19 },
      { id: 'poison_node_trail', kind: 'node', assetId: 'poison_node', x: -16, y: 21 },

      // --- Zone 3: River ford patrol & blighted approach (north-east) ---
      { id: 'poison_node_river', kind: 'node', assetId: 'poison_node', x: 5, y: 21 },
      { id: 'enemy_patrol_stalker_1', kind: 'enemy', assetId: 'blight_stalker', x: 20, y: 26, group: 'patrol' },
      { id: 'enemy_patrol_spitter_1', kind: 'enemy', assetId: 'spore_spitter', x: 25, y: 31, group: 'patrol' },
      { id: 'enemy_patrol_stalker_2', kind: 'enemy', assetId: 'blight_stalker', x: 29, y: 40, group: 'patrol' },
    ];

    const world = generateLevel1World(
      DEFAULT_LEVEL1_GEN_CONFIG,
      512,
      128,
      LevelManager.buildEntityTreeExclusions(baseEntities),
    );
    const keepPad = world.ruinPads.find((p) => p.kind === 'keep') ?? { x: 26, z: 48 };
    const entities: PlacedEntity[] = [
      ...baseEntities,
      // Seat the Castle Warden cleanly inside the open breached courtyard of the ruined keep.
      { id: 'castle_warden', kind: 'enemy', assetId: 'castle_warden', x: keepPad.x, y: keepPad.z, group: 'boss' },
    ];

    const terrain = TerrainGrid.fromGeneratedLevel1(world);
    const heightPayload = terrain.heightMapToBase64();

    return {
      id: 'act1_harbor',
      name: 'Act 1 — Moonlit Ruins',
      worldSize: terrain.worldSize,
      gridResolution: terrain.resolution,
      terrainBase64: terrain.toBase64(),
      heightMapBase64: heightPayload?.base64,
      heightMin: heightPayload?.heightMin,
      heightMax: heightPayload?.heightMax,
      forestSeed: DEFAULT_LEVEL1_GEN_CONFIG.seed,
      spawn: world.spawn,
      entities,
    };
  }

  /** Act 2 golden sunset wheatfield: the great tree + The Ronin duel. */
  public static createSunsetWheatfieldLevel(): LevelData {
    const terrain = TerrainGrid.bakeAct2Wheatfield();

    const entities: PlacedEntity[] = [
      // The great tree anchors the north side of the dueling clearing.
      { id: 'great_tree', kind: 'building', assetId: 'great_sunset_tree', x: 0, y: 4.5 },

      // Weathered stone lanterns / boundary stones ringing the clearing.
      { id: 'lantern_1', kind: 'prop', assetId: 'stone_lantern', x: -9.5, y: -1.5 },
      { id: 'lantern_2', kind: 'prop', assetId: 'stone_lantern', x: 9.5, y: -1.5 },
      { id: 'lantern_3', kind: 'prop', assetId: 'stone_lantern', x: -7.5, y: 7.5 },
      { id: 'lantern_4', kind: 'prop', assetId: 'stone_lantern', x: 7.5, y: 7.5 },
      { id: 'boundary_1', kind: 'prop', assetId: 'stone_lantern', x: -11.5, y: -5.5 },
      { id: 'boundary_2', kind: 'prop', assetId: 'stone_lantern', x: 11.5, y: -5.5 },

      // The Ronin, standing calmly before the tree in his peaceful pre-fight state.
      { id: 'the_ronin', kind: 'enemy', assetId: 'the_ronin', x: 0, y: 1.5, group: 'boss' },
    ];

    return {
      id: 'act2_wheatfield',
      name: 'Act 2 — Sunset Wheatfield',
      worldSize: terrain.worldSize,
      gridResolution: terrain.resolution,
      terrainBase64: terrain.toBase64(),
      forestSeed: 7,
      spawn: { x: 0, y: -14 },
      entities,
    };
  }

  public getTerrain(): TerrainGrid {
    return this.terrain;
  }

  /** Reserved flattened ruin pads generated for Level 1 (used in Pass 2). */
  public getRuinPads(): readonly RuinPad[] {
    return this.level1World?.ruinPads ?? [];
  }

  /** NPCs, poison nodes and light shrines the player can interact with (cached, zero per-frame allocs). */
  public getInteractableEntities(): readonly PlacedEntity[] {
    return this.interactableCache;
  }

  private refreshInteractableCache(): void {
    this.interactableCache.length = 0;
    for (let i = 0; i < this.data.entities.length; i++) {
      const e = this.data.entities[i];
      if (e.kind === 'npc' || e.kind === 'node' || e.kind === 'shrine') {
        this.interactableCache.push(e);
      }
    }
  }

  /** Mark a poison node visually spent (dimmed) after the player absorbs it. */
  public absorbPoisonNode(id: string): void {
    const entity = this.data.entities.find((e) => e.id === id);
    if (!entity || entity.kind !== 'node') return;
    this.worldModels?.setPoisonNodeAbsorbed(id, true);
  }

  /** Brighten the glow of the nearest in-range interactable (or clear it). */
  public setInteractableHighlight(entityId: string | null): void {
    this.worldModels?.setInteractableHighlight(entityId);
  }

  /** Ignite a light shrine in warm gold after the player purifies it. */
  public purifyShrine(id: string): void {
    this.setShrinePurified(id, true);
  }

  public loadLevel(data: LevelData, announce = true): void {
    this.data = data;
    this.refreshInteractableCache();
    this.theme = getLevelTheme(data.id);
    // Apply an embedded palette override (Level Exporter) on top of the theme;
    // otherwise use the darkened midnight-navy ink water default for Act 1 Harbor.
    if (data.palette) {
      this.theme = { ...this.theme, palette: clonePalette(data.palette) };
    } else if (data.id === 'act1_harbor') {
      this.theme = {
        ...this.theme,
        palette: { ...clonePalette(this.theme.palette), waterColor: '#122233' },
      };
    }
    // Register any embedded custom PNG assets so they appear in the library.
    if (data.customAssets) {
      for (const asset of data.customAssets) {
        AssetRegistry.registerCustomPng(asset);
      }
    }
    this.terrain = TerrainGrid.fromBase64(data.terrainBase64, data.gridResolution, data.worldSize);
    if (
      data.heightMapBase64 !== undefined &&
      data.heightMin !== undefined &&
      data.heightMax !== undefined
    ) {
      this.terrain.setHeightMapFromBase64(data.heightMapBase64, data.heightMin, data.heightMax);
    }
    if (data.id === 'act1_harbor') {
      const seed = data.forestSeed || DEFAULT_LEVEL1_GEN_CONFIG.seed;
      this.level1World = generateLevel1World(
        { ...DEFAULT_LEVEL1_GEN_CONFIG, seed },
        data.gridResolution,
        data.worldSize,
        LevelManager.buildEntityTreeExclusions(data.entities),
      );
      if (!this.terrain.hasElevation) {
        this.terrain.setHeightMap(this.level1World.heightMap);
      }
    } else {
      this.level1World = null;
    }
    this.engine.setTerrain(this.terrain);
    this.engine.setSpawnPoint(data.spawn.x, data.spawn.y);
    this.engine.setPlayerPosition(data.spawn.x, data.spawn.y);
    this.engine.resetCombatState();
    this.engine.progression.reset();

    this.rebuildWorldModels();
    this.rebuildWater();
    this.rebuildGroundAndGrass();
    this.rebuildForest();
    this.rebuildBuilding();
    this.rebuildWeather();
    this.rebuildColliders();
    this.rebuildEnemies();

    // Push the theme (lights, void/bloom) onto the engine.
    this.engine.applyTheme(this.theme);

    if (announce) {
      if (!this.announcedOpening && data.id === 'act1_harbor') {
        this.announcedOpening = true;
        this.engine.showToast('Something followed the boat ashore — push through the alley to the village!');
      } else if (data.id === 'act2_wheatfield') {
        this.engine.showToast('The great tree watches. The Ronin waits beneath it.');
      }
    }
  }

  /** Active level id, read by the Settings Level Selector. */
  public getActiveThemeId(): string {
    return this.theme.id;
  }

  /** Add a custom level (from the Level Loader) to the selectable list. */
  public addCustomLevel(data: LevelData): void {
    this.customLevels.set(data.id, data);
  }

  public getCustomLevel(id: string): LevelData | undefined {
    return this.customLevels.get(id);
  }

  public getCustomLevels(): LevelData[] {
    return [...this.customLevels.values()];
  }

  /** The live level data (used by the Death Screen retry + Level Exporter). */
  public getLevelData(): LevelData {
    return this.exportLevelData();
  }

  /** Live-update the wheat/grass foliage colours (Palette Studio). */
  public setFoliageColors(base: THREE.Color, tip: THREE.Color): void {
    this.grass?.setFoliageColors(base, tip);
  }

  /** Live-update the earth/path hue from the palette Ground channel. */
  public setGroundColor(color: THREE.Color): void {
    this.ground?.setGroundColor(color);
  }

  /** Live-update directional & ambient light tints across ground, foliage & fog. */
  public setLightingColors(overall: THREE.Color, ambient: THREE.Color): void {
    this.ground?.setLightingColors(overall, ambient);
    this.grass?.setLightingColors(overall, ambient);
    this.weather?.setLightingColors(overall, ambient);
  }

  /** Keep ground & typographic spire contour lighting aligned with the key light. */
  public setKeyLightDir(dir: THREE.Vector3): void {
    this.ground?.setKeyLightDir(dir);
    this.forest?.setKeyLightDir(dir);
  }

  /** Live-update the water base tint from the palette Water channel. */
  public setWaterColor(hex: string): void {
    this.water?.setWaterColor(hex);
  }

  /** Live-update the structural albedo tint from the palette Structure channel. */
  public setStructureColor(hex: string): void {
    this.worldModels?.setStructureTint(hex);
  }

  /** Push live V2.2 lookdev config into ground, foliage, forest spires, fog, and water layers. */
  public setRenderConfig(config: Readonly<V2RenderConfig>): void {
    this.ground?.setConfig(config);
    this.grass?.setConfig(config);
    this.forest?.setConfig(config);
    this.weather?.setConfig(config);
    this.water?.setConfig(config);
  }

  /** Spawn an expanding creek/harbor splash wave (e.g. dashing in water). */
  public triggerWaterSplash(x: number, y: number, dirX: number, dirY: number): void {
    this.water?.triggerSplash(x, y, dirX, dirY);
  }

  /** Character roots owned by this level (NPC models for ASCII isolation). */
  public getCharacterObjects(): readonly THREE.Object3D[] {
    return this.worldModels?.getNpcModels() ?? [];
  }

  // --- Editor-ready mutations -------------------------------------------------

  public addEntity(entity: PlacedEntity): void {
    this.data.entities.push(entity);
    this.refreshInteractableCache();
    this.applyEntityChange(entity);
  }

  public removeEntity(id: string): void {
    const idx = this.data.entities.findIndex((e) => e.id === id);
    if (idx < 0) return;
    const [removed] = this.data.entities.splice(idx, 1);
    this.refreshInteractableCache();
    this.applyEntityChange(removed);
  }

  public moveEntity(id: string, x: number, y: number): void {
    const entity = this.data.entities.find((e) => e.id === id);
    if (!entity) return;
    entity.x = x;
    entity.y = y;
    this.applyEntityChange(entity);
  }

  /** Rotate a placed entity (custom PNG assets) around its Y axis. */
  public rotateEntity(id: string, deltaRadians: number): void {
    const entity = this.data.entities.find((e) => e.id === id);
    if (!entity) return;
    entity.rotation = ((entity.rotation ?? 0) + deltaRadians) % (Math.PI * 2);
    this.applyEntityChange(entity);
  }

  /** Swap a placed Light Shrine between dormant and purified states. */
  public setShrinePurified(id: string, purified: boolean): void {
    const entity = this.data.entities.find((e) => e.id === id);
    if (!entity || entity.kind !== 'shrine') return;
    entity.purified = purified;
    this.worldModels?.setLightShrinePurified(id, purified);
  }

  /** Rebuild the layers that bake terrain into their geometry after a brush stroke. */
  public rebuildTerrainDependents(): void {
    this.rebuildWorldModels();
    this.rebuildGroundAndGrass();
    this.rebuildForest();
    this.water?.setRocks(this.collectWaterRocks());
    this.rebuildColliders();
  }

  public exportLevelData(): LevelData {
    const referenced = new Set<string>();
    for (const e of this.data.entities) {
      if (AssetRegistry.isCustomPng(e.assetId)) referenced.add(e.assetId);
    }
    const customAssets = AssetRegistry.getCustomPngAssets().filter((a) => referenced.has(a.id));

    const heightPayload = this.terrain.heightMapToBase64();

    return {
      ...this.data,
      worldSize: this.terrain.worldSize,
      gridResolution: this.terrain.resolution,
      terrainBase64: this.terrain.toBase64(),
      heightMapBase64: heightPayload?.base64,
      heightMin: heightPayload?.heightMin,
      heightMax: heightPayload?.heightMax,
      entities: this.data.entities.map((e) => ({ ...e })),
      palette: clonePalette(this.theme.palette),
      customAssets,
    };
  }

  // --- Internal rebuild helpers ----------------------------------------------

  private applyEntityChange(entity: PlacedEntity): void {
    if (entity.kind === 'enemy') {
      this.rebuildEnemies();
    } else {
      // Rebuild whichever layer owns this entity, then refresh colliders.
      this.rebuildWorldModels();
      this.rebuildForest();
      this.rebuildBuilding();
    }
    // Keep water reflections, river obstacle flow and grass shadow footprints in sync.
    this.water?.setLights(this.collectWaterLights());
    this.water?.setRocks(this.collectWaterRocks());
    this.grass?.setDarkSpots(this.collectGrassDarkSpots());
    this.grass?.setBuildingExclusions(this.collectBuildingExclusions());
    this.rebuildColliders();
  }

  /** Refresh live enemies from the placed `enemy` entities (add / move / remove). */
  private rebuildEnemies(): void {
    this.engine.enemies.spawnFromEntities(this.data.entities);
  }

  private rebuildWater(): void {
    if (this.water) {
      this.engine.removeLayer(this.water);
      this.water.dispose();
      this.water = null;
    }
    if (!this.theme.hasWater) {
      this.engine.waterObject = null;
      return;
    }
    this.water = new WaterLayer(this.terrain, this.terrain.worldSize, this.engine.renderConfig);
    this.engine.addLayer(this.water);
    this.engine.waterObject = this.water.object3D;
    this.water.setLights(this.collectWaterLights());
    this.water.setRocks(this.collectWaterRocks());
  }

  private rebuildWeather(): void {
    if (this.weather) {
      this.engine.removeLayer(this.weather);
      this.weather.dispose();
      this.weather = null;
    }
    this.weather = new WeatherLayer(
      this.engine.atlas,
      this.theme.weatherMode,
      760,
      170,
      85,
      this.engine.renderConfig,
    );
    this.weather.setLightingColors(
      hexToColor(this.theme.palette.sunColor),
      hexToColor(this.theme.palette.skyFillColor),
    );
    this.engine.addWeatherLayer(this.weather);
  }

  private rebuildGroundAndGrass(): void {
    if (this.ground) {
      this.engine.removeLayer(this.ground);
      this.ground.dispose();
    }
    if (this.grass) {
      this.engine.removeLayer(this.grass);
      this.grass.dispose();
    }

    const palette = this.theme.palette;
    const sunColor = hexToColor(palette.sunColor);
    const skyFillColor = hexToColor(palette.skyFillColor);

    this.ground = new GroundLayer(this.terrain, this.terrain.worldSize, this.engine.renderConfig);
    this.ground.setBaseTint(
      new THREE.Color(this.theme.groundTint.r, this.theme.groundTint.g, this.theme.groundTint.b),
    );
    this.ground.setGroundColor(hexToColor(palette.groundColor));
    this.ground.setLightingColors(sunColor, skyFillColor);
    this.ground.setKeyLightDir(
      new THREE.Vector3(this.theme.sunPosition.x, this.theme.sunPosition.y, this.theme.sunPosition.z),
    );

    this.grass = new GrassLayer(this.terrain, {
      foliageBase: hexToColor(palette.foliageBase),
      foliageTip: hexToColor(palette.foliageTip),
      overallLightColor: sunColor,
      ambientTintColor: skyFillColor,
      heightScale: this.theme.foliageHeightScale,
      swayAmp: this.theme.foliageSwayAmp,
      clearingCenter: { x: 0, y: 0 },
      clearingRadius: this.theme.clearingRadius,
      warmWildflowers: this.theme.id === 'act2_wheatfield',
      config: this.engine.renderConfig,
    });
    this.engine.addLayer(this.ground);
    this.engine.groundObject = this.ground.object3D;
    this.engine.addGrassLayer(this.grass);
    this.grass.setDarkSpots(this.collectGrassDarkSpots());
    this.grass.setBuildingExclusions(this.collectBuildingExclusions());
  }

  /** Warm light sources (cottages, dock, shrine, nodes) reflected on the water. */
  private collectWaterLights(): WaterLight[] {
    const lights: WaterLight[] = [];
    for (const e of this.data.entities) {
      if (e.kind === 'building' || e.kind === 'shrine' || e.kind === 'node') {
        lights.push({ x: e.x, y: e.y, radius: 3.6, intensity: e.kind === 'node' ? 0.7 : 1.0 });
      }
    }
    return lights;
  }

  /** River boulders, shoreline stones, and water-adjacent props for 2D potential-flow deflection. */
  private collectWaterRocks(): WaterRock[] {
    const rocks: WaterRock[] = [];

    // Procedural Level 1 river boulders & larger shoreline bank stones touching water.
    if (this.data.id === 'act1_harbor' && this.level1World) {
      for (const b of this.level1World.riverBoulders) {
        rocks.push({
          x: b.x,
          y: b.z,
          radius: Math.max(0.5, b.radius),
          height: b.height,
        });
      }
      for (const s of this.level1World.bankStones) {
        if (s.radius < 0.38) continue;
        if (this.terrain.getHeightAt(s.x, s.z) > 0.12) continue;
        rocks.push({
          x: s.x,
          y: s.z,
          radius: Math.max(0.38, s.radius),
          height: s.height,
        });
      }
    }

    for (const e of this.data.entities) {
      if (e.kind === 'enemy' || e.kind === 'npc') continue;
      if (e.kind === 'boulder') {
        const radius =
          e.radius ??
          (AssetRegistry.isModelAsset(e.assetId)
            ? AssetRegistry.getModelRadius(e.assetId)
            : AssetRegistry.getBoulderAsset(e.assetId).radius);
        rocks.push({ x: e.x, y: e.y, radius: Math.max(0.55, radius), height: radius * 0.9 });
        continue;
      }

      if (!AssetRegistry.isModelAsset(e.assetId)) continue;
      const colliders = AssetRegistry.getModelColliders(e.assetId);
      if (colliders && colliders.length > 0) {
        for (const c of colliders) {
          const cx = e.x + c.offsetX;
          const cy = e.y + c.offsetY;
          if (this.terrain.getRiverSDF(cx, cy) < 2.2) {
            rocks.push({ x: cx, y: cy, radius: Math.max(0.5, c.radius * 0.85), height: c.radius });
          }
        }
      } else {
        const radius = e.radius ?? AssetRegistry.getModelRadius(e.assetId);
        if (radius > 0.25 && this.terrain.getRiverSDF(e.x, e.y) < 2.2) {
          rocks.push({ x: e.x, y: e.y, radius: Math.max(0.5, radius * 0.85), height: radius });
        }
      }
    }
    return rocks;
  }

  /** Shadow footprints (trees, buildings, ruin walls, outcrops, props) that darken the grass. */
  private collectGrassDarkSpots(): GrassDarkSpot[] {
    const spots: GrassDarkSpot[] = [];
    if (this.worldModels) {
      for (const s of this.worldModels.getProceduralGrassDarkSpots()) {
        spots.push(s);
      }
    }
    for (const e of this.data.entities) {
      switch (e.kind) {
        case 'tree':
          spots.push({ x: e.x, y: e.y, radius: 2.4, strength: 0.45 });
          break;
        case 'building':
          spots.push({ x: e.x, y: e.y, radius: 3.6, strength: 0.5, cull: true });
          break;
        case 'prop':
          spots.push({ x: e.x, y: e.y, radius: 1.6, strength: 0.35 });
          break;
        case 'shrine':
        case 'node':
          spots.push({ x: e.x, y: e.y, radius: 1.8, strength: 0.35 });
          break;
        default:
          break;
      }
    }
    return spots;
  }

  /**
   * Solid structural footprints whose grass blades + wildflowers are hidden.
   * For Level 1 ruins, exclusions come only from solid wall segments, towers, and rubble
   * mounds so open ruin courtyards & fallen pillar clearings grow grass and flowers naturally.
   */
  private collectBuildingExclusions(): GrassExclusion[] {
    const exclusions: GrassExclusion[] = [];
    if (this.worldModels) {
      for (const ex of this.worldModels.getProceduralGrassExclusions()) {
        exclusions.push(ex);
      }
    }
    for (const e of this.data.entities) {
      if (e.kind !== 'building') continue;
      exclusions.push({ x: e.x, y: e.y, radius: 3.6 });
    }
    return exclusions;
  }

  private rebuildForest(): void {
    const placements = this.buildTreePlacements();
    if (this.forest) {
      this.forest.rebuild(placements);
    } else {
      this.forest = new ForestLayer(placements, this.engine.renderConfig);
      this.engine.addLayer(this.forest);
    }
    this.forest.setKeyLightDir(
      new THREE.Vector3(this.theme.sunPosition.x, this.theme.sunPosition.y, this.theme.sunPosition.z),
    );
  }

  private rebuildBuilding(): void {
    const placements = this.buildBuildingPlacements();
    if (this.building) {
      this.building.rebuild(placements);
    } else {
      this.building = new BuildingLayer(this.engine.atlas, placements);
      this.engine.addLayer(this.building);
    }
  }

  private rebuildWorldModels(): void {
    const placements = this.buildWorldModelPlacements();
    const procWorld = this.data.id === 'act1_harbor' ? this.level1World : null;
    const procTerrain = procWorld ? this.terrain : null;
    if (this.worldModels) {
      this.worldModels.rebuild(placements, procWorld, procTerrain);
    } else {
      this.worldModels = new WorldModelsLayer(placements, procWorld, procTerrain);
      this.engine.addLayer(this.worldModels);
    }
  }

  private rebuildColliders(): void {
    this.engine.collision.clear();
    if (this.forest) this.engine.collision.addMany(this.forest.getColliders());
    if (this.building) this.engine.collision.addMany(this.building.getColliders());
    if (this.worldModels) this.engine.collision.addMany(this.worldModels.getColliders());
    // Legacy WaterLayer-rendered boulders (river_boulder) still need colliders.
    for (const e of this.data.entities) {
      if (e.kind !== 'boulder') continue;
      if (AssetRegistry.isModelAsset(e.assetId)) continue;
      const radius = e.radius ?? AssetRegistry.getBoulderAsset(e.assetId).radius;
      this.engine.collision.add({ x: e.x, y: e.y, radius });
    }
  }

  private mapTreeEntityKind(assetId: string): TreeKind {
    if (assetId === 'tree_wilted' || assetId === 'wilted_tree') return 'wilted';
    if (assetId === 'tree_oak' || assetId === 'gnarled_oak') return 'oak';
    if (assetId === 'tree_pine' || assetId === 'ancient_pine') return 'pine';
    return AssetRegistry.getTreeAsset(assetId).kind;
  }

  private buildTreePlacements(): TreePlacement[] {
    // Level 2 is an endless wheatfield with no perimeter forest ring (100% untouched).
    if (this.theme.id === 'act2_wheatfield') {
      return [];
    }

    const isAct1 = this.data.id === 'act1_harbor';
    const procedural: TreePlacement[] = [];

    if (isAct1 && this.level1World) {
      for (const t of this.level1World.trees) {
        // Honour live F2 terrain brush edits (water / path painted over a grove).
        if (this.terrain.getHeightAt(t.worldX, t.worldY) < 0.35) continue;
        if (this.terrain.getPathMask(t.worldX, t.worldY) > 0.25) continue;
        procedural.push({
          kind: t.kind,
          worldX: t.worldX,
          worldY: t.worldY,
          scale: t.scale,
          elevation: this.terrain.getHeightAt(t.worldX, t.worldY) - 0.12,
        });
      }
    } else {
      for (const t of generateRiversideForest(this.terrain, this.data.forestSeed)) {
        procedural.push({
          ...t,
          elevation: this.terrain.hasElevation
            ? this.terrain.getHeightAt(t.worldX, t.worldY) - 0.12
            : 0,
        });
      }
    }

    const manual: TreePlacement[] = [];
    for (const e of this.data.entities) {
      if (e.kind !== 'tree') continue;
      // On Level 1, route all placed tree entities through ForestLayer's typographic spires;
      // on non-Act1 maps, preserve legacy model-tree routing if needed.
      if (!isAct1 && AssetRegistry.isModelAsset(e.assetId)) continue;
      const elev = this.terrain.hasElevation ? this.terrain.getHeightAt(e.x, e.y) - 0.12 : 0;
      manual.push({
        kind: this.mapTreeEntityKind(e.assetId),
        worldX: e.x,
        worldY: e.y,
        scale: 1.05,
        elevation: elev,
      });
    }
    return [...procedural, ...manual];
  }

  private buildBuildingPlacements(): BuildingPlacement[] {
    const placements: BuildingPlacement[] = [];
    for (const e of this.data.entities) {
      if (e.kind !== 'building') continue;
      if (AssetRegistry.isModelAsset(e.assetId)) continue; // 3D buildings -> world models
      placements.push({
        asset: AssetRegistry.getBuildingAsset(e.assetId),
        worldX: e.x,
        worldY: e.y,
        elevation: this.terrain.hasElevation ? this.terrain.getHeightAt(e.x, e.y) - 0.15 : 0,
      });
    }
    return placements;
  }

  private buildWorldModelPlacements(): WorldModelPlacement[] {
    const placements: WorldModelPlacement[] = [];
    const isAct1 = this.data.id === 'act1_harbor';
    for (const e of this.data.entities) {
      if (e.kind === 'enemy') continue; // enemies are owned by EnemyManager
      if (isAct1 && e.kind === 'tree') continue; // Level 1 trees -> ForestLayer typographic spires
      if (!AssetRegistry.isModelAsset(e.assetId)) continue;

      let elevation = 0;
      if (this.terrain.hasElevation) {
        const h = this.terrain.getHeightAt(e.x, e.y);
        if (e.kind === 'npc') {
          elevation = Math.max(-0.48, h);
        } else if (
          e.assetId === 'village_dock' ||
          e.assetId === 'stone_bridge' ||
          e.assetId === 'fishing_boat'
        ) {
          elevation = Math.max(0.0, h) - 0.15;
        } else {
          elevation = h - 0.15;
        }
      }

      placements.push({
        id: e.id,
        kind: e.kind,
        assetId: e.assetId,
        purified: e.purified ?? false,
        x: e.x,
        y: e.y,
        elevation,
        radius: e.radius ?? AssetRegistry.getModelRadius(e.assetId),
        rotation: e.rotation,
        colliders:
          e.radius === undefined
            ? (AssetRegistry.getModelColliders(e.assetId) ?? undefined)
            : undefined,
      });
    }
    return placements;
  }
}
