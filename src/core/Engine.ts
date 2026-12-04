import * as THREE from 'three';
import type { FrameContext, IRenderLayer, InputState } from './types';
import { InputManager } from './InputManager';
import { CollisionSystem } from './CollisionSystem';
import { PlayerStats } from './PlayerStats';
import { EnemyManager } from './EnemyManager';
import { ProgressionSystem } from './ProgressionSystem';
import { GlyphAtlas } from '../rendering/GlyphAtlas';
import { AsciiPostProcess, type AsciiPostRenderParams } from '../rendering/AsciiPostProcess';
import {
  createV2RenderConfig,
  getLevelV2Defaults,
  type V2RenderConfig,
} from '../rendering/V2RenderConfig';
import {
  disposeProceduralNormals,
  initProceduralNormals,
  syncV2SurfaceConfig,
  syncV2SurfaceLighting,
  syncV2SurfacePlayer,
} from '../rendering/ProceduralNormals';
import { Player3D } from '../rendering/Player3D';
import { Weapon } from '../rendering/Weapon';
import type { WeaponAssetId } from '../rendering/Weapons';
import { EnemyLayer } from '../rendering/EnemyLayer';
import { Hud } from '../ui/Hud';
import { DialogueBox } from '../ui/DialogueBox';
import { InventoryModal } from '../ui/InventoryModal';
import type { CustomLevelListItem, ModalServices, PlaytestTuning } from '../ui/InventoryModal';
import { StartScreen } from '../ui/StartScreen';
import { DeathScreen } from '../ui/DeathScreen';
import { InventorySystem } from './InventorySystem';
import { WORLD_BOUNDS, PLAYER_RADIUS } from './world';
import type { TerrainGrid } from './TerrainGrid';
import { LevelManager } from './LevelManager';
import { AssetRegistry } from '../data/AssetRegistry';
import {
  clonePalette,
  getLevelTheme,
  hexToColor,
  type LevelTheme,
  type PaletteConfig,
  type PaletteChannel,
} from './LevelTheme';
import type { CustomPngAsset, LevelData, PlacedEntity } from '../data/levelTypes';

const HITSTOP_DURATION = 0.028;
const SHAKE_DURATION = 0.22;
const CAMERA_LEAN_STORAGE_KEY = 'ascii-engine.camera-lean';
const PLAYTEST_TUNING_KEY = 'ascii-engine.playtest-tuning';

// Health Flask tuning.
const POTION_COOLDOWN = 0.8;
const POTION_HEAL_FRACTION = 0.45;
const POTION_PULSE_DURATION = 0.6;

const DEFAULT_TUNING: PlaytestTuning = {
  maxHealth: 100,
  maxStamina: 200,
  healthRegen: 0,
  staminaRegen: 22,
};

// Interaction + Radiant Burst tuning.
const INTERACT_RANGE = 2.8;
const RADIANT_COOLDOWN = 5.0;
const RADIANT_RADIUS = 5.5;
const RADIANT_DAMAGE = 15;
const RADIANT_STAMINA = 25;
const RADIANT_HEAL = 25;
const RADIANT_STUN_DURATION = 1.2;
const RADIANT_BURST_DURATION = 2.5;

// Right-click parry tuning.
const PARRY_COOLDOWN = 0.55;
const PARRY_WINDOW = 0.30;
const PARRY_STAMINA_COST = 10;
const PARRY_SUCCESS_COOLDOWN = 0.15;
const PARRY_STAMINA_REFUND = 35;
const PARRY_FLASH_DURATION = 0.1;
const BOSS_AGGRO_RANGE = 22;

// Tilted 3/4 camera framing: high above and to the south, looking down-north.
// A ~38 degree elevation (19 up / 24 back) shows front walls, doorways, warm
// windows, porches and upright NPCs instead of mostly dark rooftops.
const CAMERA_HEIGHT = 19;
const CAMERA_BACK = 24;
const LOOK_HEIGHT = 0.7;

// Directional shadow map: a 64-unit-wide frustum snapped to texel increments so
// shadows never crawl/shimmer and no frustum seam enters the viewport.
const SHADOW_MAP_SIZE = 2048;
const SHADOW_FRUSTUM_HALF = 32;

interface GrassShadowReceiver extends IRenderLayer {
  setDirectionalShadow?: (
    shadowMap: THREE.Texture | null,
    shadowMatrix: THREE.Matrix4,
    mapSize: THREE.Vector2,
    bias: number,
  ) => void;
}

export class Engine {
  public readonly atlas: GlyphAtlas;
  public readonly collision = new CollisionSystem();
  public readonly scene: THREE.Scene;
  /** Depth-tested typographic grass, composited in the V2.2 pass. */
  public readonly grassScene = new THREE.Scene();
  /** Depth-tested Level 1 typographic \ | / spire canopy cards (empty on Level 2). */
  public readonly canopyScene = new THREE.Scene();
  /** Ground-hugging FBM fog rendered into atmoRT (Row 4 micro-ASCII). */
  public readonly atmoScene = new THREE.Scene();
  /** Rain / fireflies / blight spores / sunset petals, rendered above the composite. */
  public readonly weatherScene = new THREE.Scene();
  /** Dev-editor collider rings, rendered last and always on top. */
  public readonly overlayScene = new THREE.Scene();
  /** Ground mesh reference, isolated into groundRT for Row 3 micro-ASCII. */
  public groundObject: THREE.Object3D | null = null;
  /** Water plane reference, isolated into waterBaseRT and hidden during depth prepass. */
  public waterObject: THREE.Object3D | null = null;
  /** Locked Engine V2.2 rendering configuration. */
  public readonly renderConfig: V2RenderConfig = createV2RenderConfig();

  private readonly container: HTMLElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly camera: THREE.OrthographicCamera;
  private readonly input: InputManager;
  private terrain: TerrainGrid | null = null;
  private levelManager: LevelManager | null = null;

  private readonly player3D: Player3D;
  public readonly weapon: Weapon;
  private readonly postProcess: AsciiPostProcess;
  private readonly hud: Hud;
  private readonly dialogueBox: DialogueBox;
  private readonly inventoryModal: InventoryModal;
  private readonly startScreen: StartScreen;
  private readonly deathScreen: DeathScreen;
  public readonly stats = new PlayerStats();
  public readonly enemies: EnemyManager;
  private readonly enemyLayer: EnemyLayer;
  public readonly progression = new ProgressionSystem();
  public readonly inventory = new InventorySystem();
  private readonly layers: IRenderLayer[] = [];
  private readonly grassShadowReceivers: GrassShadowReceiver[] = [];

  // Nocturnal lighting rig.
  private readonly moonLight: THREE.DirectionalLight;
  private readonly hemiLight: THREE.HemisphereLight;
  private readonly lanternLight: THREE.PointLight;

  // Level theme + live palette (Level 1 midnight harbor vs Level 2 sunset field).
  private activeTheme: LevelTheme = getLevelTheme('act1_harbor');
  private activePalette: PaletteConfig = clonePalette(getLevelTheme('act1_harbor').palette);
  private readonly sunOffset = new THREE.Vector3(-16, 28, 16);

  // Reusable vectors for light-view-space shadow-map texel snapping (zero shadow crawl).
  private readonly shadowFwd = new THREE.Vector3();
  private readonly shadowRight = new THREE.Vector3();
  private readonly shadowUp = new THREE.Vector3();
  private readonly shadowCenter = new THREE.Vector3();
  private readonly worldUp = new THREE.Vector3(0, 1, 0);

  // Half-res transparent target capturing the mirrored player for the water
  // reflection (one lightweight draw call per frame), plus pre-allocated scratch
  // buffers to eliminate all per-frame heap allocations in render/update loops.
  private readonly playerReflectionRT: THREE.WebGLRenderTarget;
  private readonly reflectionSize = new THREE.Vector2();
  private readonly reflPrevColor = new THREE.Color();
  private readonly reflReflectables: THREE.Object3D[] = [];
  private readonly reflHidden: THREE.Object3D[] = [];
  private readonly reflMaterials: THREE.Material[] = [];
  private readonly reflSides: THREE.Side[] = [];
  private readonly reflScaleY: number[] = [];
  private readonly reflPosY: number[] = [];
  private readonly reflStack: THREE.Object3D[] = [];
  private readonly characterObjectsScratch: THREE.Object3D[] = [];
  private readonly worldPickScratch = { x: 0, y: 0 };
  private readonly aimScratch = { x: 0, y: 0 };
  private readonly postRenderParams: AsciiPostRenderParams;
  private readonly frameCtx: FrameContext;
  private readonly hudStateScratch: Parameters<Hud['update']>[0];

  // Cached raycast helpers for screen -> ground-plane picking.
  private readonly raycaster = new THREE.Raycaster();
  private readonly groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  private readonly ndcVec = new THREE.Vector2();
  private readonly hitVec = new THREE.Vector3();

  private viewHeight = 14.5;
  private editorMode = false;
  public readonly playerPos = new THREE.Vector2(0, 0);
  private readonly clock = new THREE.Clock();
  private rafId: number | null = null;

  // Camera follow focus + optional lean/sway on A/D strafing, persisted and
  // user-toggleable from the Settings tab.
  private readonly camFocus = new THREE.Vector2(0, 0);
  private camFocusY = 0;
  private readonly prevPlayerPos = new THREE.Vector2(0, 0);
  private cameraLeanEnabled = this.loadCameraLeanEnabled();
  private leanAmount = 0;

  // Combat feedback + respawn state.
  private hitstopTimer = 0;
  private shakeTimer = 0;
  private shakeIntensity = 0;
  private knockbackX = 0;
  private knockbackY = 0;
  private readonly spawnPoint = new THREE.Vector2(0, 0);

  // Dash + ability + dialogue state.
  private dashDirX = 0;
  private dashDirY = 0;
  private radiantCooldown = 0;
  private radiantBurstTimer = 0;
  private dialogueOpen = false;
  private inventoryOpen = false;
  private currentInteract: PlacedEntity | null = null;
  private pendingRoninStart = false;
  private pendingRoninPhase2 = false;
  private roninInteract = false;
  private roninFightActive = false;

  // Screen state (start screen / death screen) + flask state.
  private startScreenActive = true;
  private deathScreenActive = false;
  private deathContext: string | null = null;
  private potionCooldown = 0;
  private potionPulseTimer = 0;

  // Parry state + live aim direction (world space) for projectile deflects.
  private parryCooldown = 0;
  private parryActiveTimer = 0;
  private parryFlashTimer = 0;
  public aimX = 0;
  public aimY = 1;

  // Directional camera punch (decays quickly) + lazily-created clang synth.
  private punchX = 0;
  private punchZ = 0;
  private audioContext: AudioContext | null = null;

  constructor(container: HTMLElement) {
    this.container = container;

    this.renderer = new THREE.WebGLRenderer({ antialias: false });
    // Cap internal RT pixel ratio at 1.25x: ASCII cells quantize to 4px/8px, so 2x Retina
    // offscreen targets waste >60% GPU fill-rate with no visible gain.
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.25));
    this.renderer.setSize(container.clientWidth, container.clientHeight);
    this.renderer.setClearColor(0x000000, 1);
    // Every clear is managed explicitly by the multi-pass renderer so a stray
    // autoClear can never wipe the ASCII pass underneath the overlays.
    this.renderer.autoClear = false;
    container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color('#000000');

    const aspect = container.clientWidth / container.clientHeight;
    this.camera = new THREE.OrthographicCamera(
      (-this.viewHeight * aspect) / 2,
      (this.viewHeight * aspect) / 2,
      this.viewHeight / 2,
      -this.viewHeight / 2,
      0.1,
      100,
    );
    this.camera.position.set(0, CAMERA_HEIGHT, CAMERA_BACK);
    this.camera.lookAt(0, LOOK_HEIGHT, 0);

    this.input = new InputManager(container);
    this.atlas = new GlyphAtlas();

    // Generate cached mipmapped procedural normal maps once at startup.
    initProceduralNormals(this.renderer.capabilities.getMaxAnisotropy());
    syncV2SurfaceConfig(this.renderConfig);

    this.postProcess = new AsciiPostProcess(this.atlas, this.renderConfig);

    this.player3D = new Player3D();
    this.scene.add(this.player3D.group);
    this.weapon = new Weapon(this.player3D.handPivot);

    // Quarter-res transparent target for lightweight dynamic-character reflections.
    this.playerReflectionRT = new THREE.WebGLRenderTarget(1, 1, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
      format: THREE.RGBAFormat,
      depthBuffer: true,
    });
    this.resizePlayerReflection();

    // Real PCF soft-shadow moonlight from the south-west, tracking the player.
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    // Shadow maps are updated exactly once per frame, right before the main
    // world render (AsciiPostProcess sets `needsUpdate`). Keeping autoUpdate
    // off prevents the depth prepass and the HUD portrait from re-rendering
    // them (a per-frame GPU cost that caused movement stutter).
    this.renderer.shadowMap.autoUpdate = false;

    this.moonLight = new THREE.DirectionalLight(
      this.renderConfig.overallLightColor,
      this.renderConfig.keyLightIntensity,
    );
    this.moonLight.position.set(-16, 28, 16);
    this.moonLight.castShadow = true;
    this.moonLight.shadow.mapSize.set(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE);
    const shadowCam = this.moonLight.shadow.camera;
    shadowCam.left = -SHADOW_FRUSTUM_HALF;
    shadowCam.right = SHADOW_FRUSTUM_HALF;
    shadowCam.top = SHADOW_FRUSTUM_HALF;
    shadowCam.bottom = -SHADOW_FRUSTUM_HALF;
    shadowCam.near = 1;
    shadowCam.far = 90;
    shadowCam.updateProjectionMatrix();
    // Small negative depth bias + normal bias keeps PCF shadows acne-free and
    // lets the widened frustum never draw a seam through the viewport.
    this.moonLight.shadow.bias = -0.00045;
    this.moonLight.shadow.normalBias = 0.032;
    this.scene.add(this.moonLight);
    this.scene.add(this.moonLight.target);

    // Cool silver-slate sky fill with readable dark-slate ground bounce so
    // shadowed faces of cottages, piers, and castle walls keep legible relief.
    this.hemiLight = new THREE.HemisphereLight(0x6d88a8, 0x1c2a33, 0.68);
    this.scene.add(this.hemiLight);

    // Decoupled local player hip lantern (castShadow = false so walking never shifts world shadows).
    this.lanternLight = new THREE.PointLight(0xff9900, 1.0, 5.5, 2);
    this.lanternLight.castShadow = false;
    this.lanternLight.position.set(0, 0.9, 0);
    this.scene.add(this.lanternLight);

    this.enemies = new EnemyManager(this);
    this.enemyLayer = new EnemyLayer(this.enemies);
    this.addLayer(this.enemyLayer);

    this.hud = new Hud(container);
    this.dialogueBox = new DialogueBox(container);

    // Apply persisted playtest tuning before the first level load resets stats.
    this.applyTuning(this.loadTuning());
    // Restore any user-imported PNG assets from localStorage.
    AssetRegistry.loadCustomPngs();

    const services: ModalServices = {
      getTuning: () => this.getTuning(),
      setMaxHealth: (v) => this.setMaxHealth(v),
      setMaxStamina: (v) => this.setMaxStamina(v),
      setHealthRegen: (v) => this.setHealthRegen(v),
      setStaminaRegen: (v) => this.setStaminaRegen(v),
      resetStats: () => this.resetStats(),
      getCustomAssets: () => AssetRegistry.getCustomPngAssets(),
      registerPng: (asset) => this.registerCustomPng(asset),
      deletePng: (id) => this.deleteCustomPng(id),
      exportLevel: () => this.exportLevelJson(),
      loadLevelFromJson: (json) => this.loadLevelFromJson(json),
      getCustomLevels: () => this.getCustomLevels(),
      playCustomLevel: (id) => this.loadLevel(id),
      returnToTitle: () => this.returnToTitle(),
    };

    this.inventoryModal = new InventoryModal(
      container,
      this.inventory,
      this.progression,
      {
        getCameraLeanEnabled: () => this.cameraLeanEnabled,
        setCameraLeanEnabled: (enabled) => this.setCameraLeanEnabled(enabled),
      },
      {
        getActiveLevelId: () => this.activeTheme.id,
        loadLevel: (id) => this.loadLevel(id),
        getPalette: () => this.activePalette,
        setPaletteChannel: (channel, hex) => this.setPaletteChannel(channel, hex),
        resetPalette: () => this.resetPalette(),
        getRenderConfig: () => this.getRenderConfig(),
        setRenderConfig: (patch) => this.setRenderConfig(patch),
        resetRenderConfig: () => this.resetRenderConfig(),
      },
      services,
    );

    this.startScreen = new StartScreen(container, {
      onSelectLevel: (id) => this.loadLevel(id),
      onOpenOptions: () => this.openModalFromTitle('settings'),
      onOpenAssets: () => this.openModalFromTitle('assets'),
      getCustomLevels: () => this.getCustomLevels(),
    });

    this.deathScreen = new DeathScreen(container, {
      onRetry: () => this.retryAttempt(),
      onMainMenu: () => this.returnToTitle(),
    });

    // The sidebar [I] button toggles the gear & quest screen.
    this.hud.setInventoryHandler(() => this.toggleInventory());

    // Shrine purification heals the player through this handler.
    this.progression.setHealHandler((amount) => this.stats.heal(amount));

    // Start on the Title Screen over the live world; hide the HUD until play.
    this.startScreen.show();
    this.hud.setVisible(false);

    this.postRenderParams = {
      renderer: this.renderer,
      worldScene: this.scene,
      worldCamera: this.camera,
      groundObject: null,
      waterObject: null,
      characterObjects: this.characterObjectsScratch,
      playerObject: this.player3D.group,
      grassScene: this.grassScene,
      canopyScene: this.canopyScene,
      atmoScene: this.atmoScene,
      weatherScene: this.weatherScene,
      overlayScene: this.overlayScene,
      playerPos: this.playerPos,
    };

    this.frameCtx = {
      dt: 0,
      elapsed: 0,
      playerPos: { x: 0, y: 0 },
      input: this.input.getState(),
      corruption: 0,
      virtue: 0,
    };

    this.hudStateScratch = {
      health: 100,
      maxHealth: 100,
      stamina: 200,
      maxStamina: 200,
      corruption: 0,
      virtue: 0,
      dashUnlocked: false,
      dashReady: true,
      dashCooldownFraction: 0,
      dashCooldownSeconds: 0,
      radiantUnlocked: false,
      radiantReady: false,
      radiantCooldownFraction: 0,
      radiantCooldownSeconds: 0,
      parryReady: true,
      parryCooldownFraction: 0,
      parryCooldownSeconds: 0,
      flaskCharges: 0,
      flaskMax: 0,
      bossVisible: false,
      bossName: '',
      bossSubtitle: '',
      bossHpFraction: 0,
    };

    this.applyViewport();
    this.postProcess.setSize(this.renderer);
    this.camera.updateMatrixWorld(true);
    window.addEventListener('resize', this.onResize);
  }

  public addLayer(layer: IRenderLayer & { canopyObject3D?: THREE.Object3D }): void {
    this.layers.push(layer);
    this.scene.add(layer.object3D);
    if (layer.canopyObject3D) {
      this.canopyScene.add(layer.canopyObject3D);
    }
    this.postProcess.invalidateSceneCache();
  }

  /** Add a layer whose object renders in the separate depth-tested grass pass. */
  public addGrassLayer(layer: GrassShadowReceiver): void {
    this.layers.push(layer);
    this.grassScene.add(layer.object3D);
    if (typeof layer.setDirectionalShadow === 'function') {
      this.grassShadowReceivers.push(layer);
      layer.setDirectionalShadow(
        this.moonLight.shadow.map?.texture ?? null,
        this.moonLight.shadow.matrix,
        this.moonLight.shadow.mapSize,
        this.moonLight.shadow.bias,
      );
    }
  }

  /** Add a layer whose object renders above the ASCII + grass composite (plus optional fog in atmoScene). */
  public addWeatherLayer(layer: IRenderLayer & { fogObject3D?: THREE.Object3D }): void {
    this.layers.push(layer);
    this.weatherScene.add(layer.object3D);
    if (layer.fogObject3D) {
      this.atmoScene.add(layer.fogObject3D);
    }
  }

  public removeLayer(
    layer: GrassShadowReceiver & { fogObject3D?: THREE.Object3D; canopyObject3D?: THREE.Object3D },
  ): void {
    const i = this.layers.indexOf(layer);
    if (i >= 0) this.layers.splice(i, 1);
    const gi = this.grassShadowReceivers.indexOf(layer);
    if (gi >= 0) this.grassShadowReceivers.splice(gi, 1);
    this.scene.remove(layer.object3D);
    this.grassScene.remove(layer.object3D);
    this.weatherScene.remove(layer.object3D);
    if (layer.canopyObject3D) {
      this.canopyScene.remove(layer.canopyObject3D);
    }
    if (layer.fogObject3D) {
      this.atmoScene.remove(layer.fogObject3D);
    }
    if (layer.object3D === this.groundObject) {
      this.groundObject = null;
    }
    this.postProcess.invalidateSceneCache();
  }

  public setTerrain(terrain: TerrainGrid): void {
    this.terrain = terrain;
    this.enemyLayer.setTerrain(terrain);
  }

  private getPlayerGroundY(x = this.playerPos.x, y = this.playerPos.y): number {
    if (!this.terrain) return 0;
    return Math.max(-0.48, this.terrain.getHeightAt(x, y));
  }

  public setLevelManager(levelManager: LevelManager): void {
    this.levelManager = levelManager;
  }

  /** Load a level by id (built-in or custom, used by selectors + Start Screen). */
  public loadLevel(id: string): void {
    let data: LevelData;
    if (id === 'act2_wheatfield') {
      data = LevelManager.createSunsetWheatfieldLevel();
    } else if (id === 'act1_harbor') {
      data = LevelManager.createDefaultVillageLevel();
    } else {
      const custom = this.levelManager?.getCustomLevel(id);
      if (!custom) return;
      data = custom;
    }
    this.beginLevelLoad(data);
  }

  /** Common reset + level handoff, then leave any menu / death screen. */
  private beginLevelLoad(data: LevelData): void {
    this.pendingRoninStart = false;
    this.pendingRoninPhase2 = false;
    this.roninInteract = false;
    this.roninFightActive = false;
    this.deathContext = null;
    this.startScreenActive = false;
    this.deathScreenActive = false;
    this.startScreen.hide();
    this.deathScreen.hide();
    this.hud.setVisible(true);
    this.levelManager?.loadLevel(data);
    this.postProcess.invalidateSceneCache();
    this.closeInventory();
    this.drainGameplayInput();
  }

  /** Apply a level's theme to the lighting rig + post-process (called on load). */
  public applyTheme(theme: LevelTheme): void {
    this.activeTheme = theme;
    this.activePalette = clonePalette(theme.palette);
    this.sunOffset.set(theme.sunPosition.x, theme.sunPosition.y, theme.sunPosition.z);
    this.moonLight.intensity = theme.sunIntensity;
    this.hemiLight.intensity = theme.skyFillIntensity;
    Object.assign(this.renderConfig, getLevelV2Defaults(theme.id));
    if (theme.id === 'act1_harbor') {
      this.activePalette.groundColor = this.renderConfig.groundColor;
      this.activePalette.foliageBase = this.renderConfig.grassBaseColor;
      this.activePalette.foliageTip = this.renderConfig.grassTipColor;
    }
    this.applyRenderConfig();
    this.syncPalette();
    this.updateKeyLightShadowCamera();
  }

  /** Return a snapshot of the live V2.2 rendering configuration (Settings sliders). */
  public getRenderConfig(): V2RenderConfig {
    return { ...this.renderConfig };
  }

  /** Live-update one or more Renderer V2.2 lookdev settings. */
  public setRenderConfig(patch: Partial<V2RenderConfig>): void {
    Object.assign(this.renderConfig, patch);
    this.applyRenderConfig();
  }

  /** Restore the locked Moonlit Ruins / Sunset V2.2 defaults for the active level. */
  public resetRenderConfig(): void {
    Object.assign(this.renderConfig, getLevelV2Defaults(this.activeTheme.id));
    this.applyRenderConfig();
  }

  private applyRenderConfig(): void {
    this.postProcess.setConfig(this.renderConfig, this.renderer);
    this.levelManager?.setRenderConfig(this.renderConfig);
    syncV2SurfaceConfig(this.renderConfig);
  }

  /** Live-edit one palette channel (HSV colour wheel / Palette Studio). */
  public setPaletteChannel(channel: PaletteChannel, hex: string): void {
    this.activePalette[channel] = hex;
    this.syncPalette();
  }

  /** Restore the active level's preset palette. */
  public resetPalette(): void {
    this.activePalette = clonePalette(this.activeTheme.palette);
    if (this.activeTheme.id === 'act1_harbor') {
      const defaults = getLevelV2Defaults('act1_harbor');
      this.activePalette.groundColor = defaults.groundColor;
      this.activePalette.foliageBase = defaults.grassBaseColor;
      this.activePalette.foliageTip = defaults.grassTipColor;
    }
    this.syncPalette();
  }

  /** Push the live palette into lights, post-process and foliage. */
  private syncPalette(): void {
    const p = this.activePalette;
    const sunColor = hexToColor(p.sunColor);
    const skyFillColor = hexToColor(p.skyFillColor);
    const groundColor = hexToColor(p.groundColor);

    this.moonLight.color.copy(sunColor);
    this.hemiLight.color.copy(skyFillColor);
    this.hemiLight.groundColor.copy(
      this.activeTheme.hemiGroundColor
        ? hexToColor(this.activeTheme.hemiGroundColor)
        : groundColor,
    );
    this.postProcess.setBgColor(hexToColor(p.asciiVoidColor));
    this.postProcess.setGroundColor(groundColor);
    this.postProcess.setBloomTint(hexToColor(p.bloomTint));
    syncV2SurfaceLighting(sunColor, skyFillColor, this.sunOffset);
    this.levelManager?.setFoliageColors(hexToColor(p.foliageBase), hexToColor(p.foliageTip));
    this.levelManager?.setLightingColors(sunColor, skyFillColor);
    this.levelManager?.setKeyLightDir(this.sunOffset);
    this.levelManager?.setGroundColor(groundColor);
    this.levelManager?.setWaterColor(p.waterColor);
    this.levelManager?.setStructureColor(p.structureColor);
  }

  /** Close the inventory modal (used by the level selector). */
  private closeInventory(): void {
    if (this.inventoryOpen) {
      this.inventoryOpen = false;
      this.inventoryModal.close();
    }
  }

  public setPlayerPosition(x: number, y: number): void {
    const gy = this.getPlayerGroundY(x, y);
    this.playerPos.set(x, y);
    this.camFocus.set(x, y);
    this.camFocusY = gy;
    this.prevPlayerPos.set(x, y);
    this.player3D.group.position.set(x, gy, -y);
    this.camera.position.set(x, CAMERA_HEIGHT + gy, -y + CAMERA_BACK);
    this.camera.lookAt(x, LOOK_HEIGHT + gy, -y);
    this.camera.updateMatrixWorld(true);
    this.updateKeyLightShadowCamera();
    this.lanternLight.position.set(x, gy + 0.9, -y);
    syncV2SurfacePlayer(this.playerPos, this.camera, gy);
  }

  public setSpawnPoint(x: number, y: number): void {
    this.spawnPoint.set(x, y);
  }

  /** Show a transient toast banner (used by level load + quest beats). */
  public showToast(text: string): void {
    this.hud.showToast(text);
  }

  /** True while the player's active parry window is open. */
  public isParryActive(): boolean {
    return this.parryActiveTimer > 0;
  }

  /** Parry payoff: refund stamina, cut cooldown, hitstop + camera punch + flash. */
  public onParrySuccess(): void {
    this.stats.restoreStamina(PARRY_STAMINA_REFUND);
    this.parryCooldown = Math.min(this.parryCooldown, PARRY_SUCCESS_COOLDOWN);
    this.triggerHitstop(0.08);
    this.triggerShake(0.3, 0.16);
    this.parryFlashTimer = PARRY_FLASH_DURATION;
  }

  /** Melee-only parry payoff: directional camera punch + synthesized clang. */
  public onMeleeParry(dirX: number, dirY: number): void {
    this.triggerCameraPunch(dirX, dirY, 0.5);
    this.playParryClang();
  }

  /** Blinding white screen flash (draw counter, parry counter, transitions). */
  public triggerScreenFlash(duration = PARRY_FLASH_DURATION): void {
    this.parryFlashTimer = Math.max(this.parryFlashTimer, duration);
  }

  /** Synthesized metallic clash, exposed for boss counters. */
  public playClang(): void {
    this.playParryClang();
  }

  /** Nudge the camera in a fixed world direction, decaying over a few frames. */
  public triggerCameraPunch(dirX: number, dirY: number, amount: number): void {
    this.punchX += dirX * amount;
    this.punchZ += -dirY * amount;
  }

  /**
   * Synthesized metallic sword clang (Web Audio). Created lazily on the first
   * parry so the AudioContext initialises inside a real user gesture; no
   * external audio assets are required.
   */
  private playParryClang(): void {
    try {
      if (!this.audioContext) {
        const Ctor =
          (window as { AudioContext?: typeof AudioContext }).AudioContext ??
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!Ctor) return;
        this.audioContext = new Ctor();
      }
      const ctx = this.audioContext;
      if (ctx.state === 'suspended') void ctx.resume();

      const now = ctx.currentTime;
      const master = ctx.createGain();
      master.gain.setValueAtTime(0.32, now);
      master.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);
      master.connect(ctx.destination);

      // Ringing metallic partials through a tight bandpass.
      const band = ctx.createBiquadFilter();
      band.type = 'bandpass';
      band.frequency.setValueAtTime(2100, now);
      band.Q.setValueAtTime(7, now);
      band.connect(master);

      const partials = [1640, 2190, 980];
      for (const freq of partials) {
        const osc = ctx.createOscillator();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(freq, now);
        osc.detune.setValueAtTime((Math.random() - 0.5) * 36, now);
        osc.connect(band);
        osc.start(now);
        osc.stop(now + 0.24);
      }

      // Bright noise attack for the initial "clang" transient.
      const noiseFrames = Math.max(1, Math.floor(ctx.sampleRate * 0.04));
      const buffer = ctx.createBuffer(1, noiseFrames, ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
      const noise = ctx.createBufferSource();
      noise.buffer = buffer;
      const high = ctx.createBiquadFilter();
      high.type = 'highpass';
      high.frequency.setValueAtTime(3200, now);
      const noiseGain = ctx.createGain();
      noiseGain.gain.setValueAtTime(0.5, now);
      noiseGain.gain.exponentialRampToValueAtTime(0.001, now + 0.05);
      noise.connect(high);
      high.connect(noiseGain);
      noiseGain.connect(master);
      noise.start(now);
      noise.stop(now + 0.06);
    } catch {
      // Audio is best-effort; a missing context never interrupts combat.
    }
  }

  /** Freeze the simulation for a few frames on a melee connect. */
  public triggerHitstop(duration = HITSTOP_DURATION): void {
    this.hitstopTimer = Math.max(this.hitstopTimer, duration);
  }

  /** Nudge the camera for a short, decaying shake. */
  public triggerShake(intensity = 0.18, duration = SHAKE_DURATION): void {
    this.shakeIntensity = Math.max(this.shakeIntensity, intensity);
    this.shakeTimer = Math.max(this.shakeTimer, duration);
  }

  /** Add a knockback velocity to the player (decays smoothly in the sim step). */
  public applyPlayerKnockback(vx: number, vy: number): void {
    this.knockbackX = vx;
    this.knockbackY = vy;
  }

  /** Reset transient combat state when (re)loading a level. */
  public resetCombatState(): void {
    this.hitstopTimer = 0;
    this.shakeTimer = 0;
    this.shakeIntensity = 0;
    this.knockbackX = 0;
    this.knockbackY = 0;
    this.stats.reset();
    this.radiantCooldown = 0;
    this.radiantBurstTimer = 0;
    this.parryCooldown = 0;
    this.parryActiveTimer = 0;
    this.parryFlashTimer = 0;
    this.punchX = 0;
    this.punchZ = 0;
    this.currentInteract = null;
    this.pendingRoninStart = false;
    this.pendingRoninPhase2 = false;
    this.roninInteract = false;
    this.roninFightActive = false;
    if (this.dialogueBox.isOpen) {
      this.dialogueBox.close();
      this.dialogueOpen = false;
    }
    if (this.inventoryModal.isOpen) {
      this.inventoryModal.close();
      this.inventoryOpen = false;
    }
  }

  /**
   * Toggle the dev editor's free camera mode. While enabled, player movement,
   * wading damage, stamina drain and weapon swings are paused so WASD/arrows can
   * pan the camera instead.
   */
  public setEditorMode(enabled: boolean): void {
    this.editorMode = enabled;
    if (enabled) {
      // Clear any queued attack so enabling the editor never fires a stale swing.
      this.input.takeAttack();
    }
  }

  /** Whether the camera sways/leans into A/D strafing (default: off). */
  public getCameraLeanEnabled(): boolean {
    return this.cameraLeanEnabled;
  }

  /** Toggle camera lean/sway live, persisting the choice to localStorage. */
  public setCameraLeanEnabled(enabled: boolean): void {
    this.cameraLeanEnabled = enabled;
    try {
      localStorage.setItem(CAMERA_LEAN_STORAGE_KEY, enabled ? 'true' : 'false');
    } catch {
      // Storage may be unavailable (e.g. private mode); the toggle still works.
    }
  }

  private loadCameraLeanEnabled(): boolean {
    try {
      return localStorage.getItem(CAMERA_LEAN_STORAGE_KEY) === 'true';
    } catch {
      return false;
    }
  }

  /** The WebGL canvas the editor attaches its pointer handlers to. */
  public get canvas(): HTMLCanvasElement {
    return this.renderer.domElement;
  }

  /** Convert pointer client coordinates into world-space (x, y) on the Y = 0 plane. */
  public screenToWorld(clientX: number, clientY: number): { x: number; y: number } {
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) {
      return { x: this.playerPos.x, y: this.playerPos.y };
    }
    const ndcX = ((clientX - rect.left) / rect.width) * 2 - 1;
    const ndcY = -(((clientY - rect.top) / rect.height) * 2 - 1);
    const pt = this.ndcToWorld(ndcX, ndcY);
    return { x: pt.x, y: pt.y };
  }

  /** Raycast a normalised-device point through the tilted camera onto the active ground elevation plane (reuses scratch). */
  private ndcToWorld(ndcX: number, ndcY: number): { x: number; y: number } {
    this.ndcVec.set(ndcX, ndcY);
    this.raycaster.setFromCamera(this.ndcVec, this.camera);
    this.groundPlane.constant = this.editorMode ? 0 : -this.camFocusY;
    if (this.raycaster.ray.intersectPlane(this.groundPlane, this.hitVec)) {
      this.worldPickScratch.x = this.hitVec.x;
      this.worldPickScratch.y = -this.hitVec.z;
    } else {
      this.worldPickScratch.x = this.playerPos.x;
      this.worldPickScratch.y = this.playerPos.y;
    }
    return this.worldPickScratch;
  }

  /** Character roots isolated into the dedicated `charRT` by the post-process (reuses scratch). */
  private fillCharacterObjects(): THREE.Object3D[] {
    const out = this.characterObjectsScratch;
    out.length = 0;
    out.push(this.player3D.group, this.enemyLayer.object3D);
    if (this.levelManager) {
      const npcs = this.levelManager.getCharacterObjects();
      for (let i = 0; i < npcs.length; i++) {
        out.push(npcs[i]);
      }
    }
    return out;
  }

  public start(): void {
    this.clock.start();
    const tick = () => {
      this.rafId = requestAnimationFrame(tick);
      const dt = Math.min(this.clock.getDelta(), 0.05);
      const elapsed = this.clock.getElapsedTime();

      this.update(dt, elapsed);
      // Guarantee camera world matrices are up-to-date after follow/damping/zoom
      // before surface uniforms, reflections, grid-lock offsets, or scene RTs run.
      this.camera.updateMatrixWorld(true);
      syncV2SurfacePlayer(this.playerPos, this.camera, this.getPlayerGroundY());

      this.player3D.renderPortrait(
        this.renderer,
        elapsed,
        !this.startScreenActive && !this.deathScreenActive,
      );
      for (let i = 0; i < this.layers.length; i++) {
        this.layers[i].preRender?.(this.renderer);
      }

      this.renderPlayerReflection();
      this.syncGrassDirectionalShadow();

      // Multi-tier Engine V2.2 render pipeline: groundRT, waterBaseRT, worldRT/mask,
      // charRT/mask, grassRT, half-res atmoRT, quarter-res blooms -> screen.
      const rp = this.postRenderParams;
      rp.groundObject = this.groundObject;
      rp.waterObject = this.waterObject;
      rp.characterObjects = this.fillCharacterObjects();
      this.postProcess.render(rp);
    };
    tick();
  }

  private get aspect(): number {
    return this.container.clientWidth / this.container.clientHeight;
  }

  private applyViewport(): void {
    const aspect = this.aspect;
    this.camera.left = (-this.viewHeight * aspect) / 2;
    this.camera.right = (this.viewHeight * aspect) / 2;
    this.camera.top = this.viewHeight / 2;
    this.camera.bottom = -this.viewHeight / 2;
    this.camera.updateProjectionMatrix();
  }

  /** Resize the quarter-res reflection target to 0.25x the drawing buffer. */
  private resizePlayerReflection(): void {
    this.renderer.getDrawingBufferSize(this.reflectionSize);
    const width = Math.max(1, Math.floor(this.reflectionSize.x / 4));
    const height = Math.max(1, Math.floor(this.reflectionSize.y / 4));
    this.playerReflectionRT.setSize(width, height);
  }

  /**
   * Capture ONLY dynamic characters (Player3D + active enemies), mirrored across
   * the water plane (y = -0.05), into the quarter-res (0.25x) reflection target.
   * Never re-renders static world buildings/trees so reflection draw calls stay minimal.
   */
  private renderPlayerReflection(): void {
    if (!this.waterObject || !this.waterObject.visible) return;

    this.renderer.getDrawingBufferSize(this.reflectionSize);
    const targetW = Math.max(1, Math.floor(this.reflectionSize.x / 4));
    const targetH = Math.max(1, Math.floor(this.reflectionSize.y / 4));
    if (this.playerReflectionRT.width !== targetW || this.playerReflectionRT.height !== targetH) {
      this.playerReflectionRT.setSize(targetW, targetH);
    }

    const playerGroup = this.player3D.group;
    const enemyGroup = this.enemyLayer.object3D;

    // Reflect ONLY dynamic characters (Player3D + enemies); hide all world geometry,
    // ground, water, and static props while keeping scene lights active.
    const reflectables = this.reflReflectables;
    const hidden = this.reflHidden;
    reflectables.length = 0;
    hidden.length = 0;
    if (playerGroup.visible) reflectables.push(playerGroup);
    if (enemyGroup.visible) reflectables.push(enemyGroup);

    const sceneChildren = this.scene.children;
    for (let i = 0; i < sceneChildren.length; i++) {
      const child = sceneChildren[i];
      if (child === playerGroup || child === enemyGroup) continue;
      if ((child as THREE.Light).isLight) continue;
      if (child.visible) {
        child.visible = false;
        hidden.push(child);
      }
    }

    // The mirrored meshes flip winding order, so render them double-sided to
    // avoid hollow/inside-out culling on cloaks, rooflines and canopies.
    const mats = this.reflMaterials;
    const sides = this.reflSides;
    const stack = this.reflStack;
    mats.length = 0;
    sides.length = 0;
    stack.length = 0;
    for (let i = 0; i < reflectables.length; i++) {
      stack.push(reflectables[i]);
    }
    while (stack.length > 0) {
      const obj = stack.pop()!;
      const mesh = obj as THREE.Mesh;
      if (mesh.isMesh) {
        const material = mesh.material;
        if (Array.isArray(material)) {
          for (let m = 0; m < material.length; m++) {
            const mat = material[m];
            mats.push(mat);
            sides.push(mat.side);
            mat.side = THREE.DoubleSide;
          }
        } else {
          mats.push(material);
          sides.push(material.side);
          material.side = THREE.DoubleSide;
        }
      }
      const ch = obj.children;
      for (let i = 0; i < ch.length; i++) {
        stack.push(ch[i]);
      }
    }

    const prevShadowEnabled = this.renderer.shadowMap.enabled;
    const prevTarget = this.renderer.getRenderTarget();
    const prevBackground = this.scene.background;
    this.renderer.getClearColor(this.reflPrevColor);
    const prevAlpha = this.renderer.getClearAlpha();

    // Mirror each reflectable across the active water plane (y = 0.0 on Level 1).
    const waterY = this.waterObject.position.y;
    const scaleY = this.reflScaleY;
    const posY = this.reflPosY;
    scaleY.length = reflectables.length;
    posY.length = reflectables.length;
    for (let i = 0; i < reflectables.length; i++) {
      const reflectable = reflectables[i];
      scaleY[i] = reflectable.scale.y;
      posY[i] = reflectable.position.y;
      reflectable.scale.y = -1;
      reflectable.position.y = waterY * 2 - posY[i];
    }

    this.renderer.shadowMap.enabled = false;
    this.scene.background = null;

    this.renderer.setRenderTarget(this.playerReflectionRT);
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.clear(true, true, true);
    this.renderer.render(this.scene, this.camera);

    this.renderer.setRenderTarget(prevTarget);
    this.renderer.setClearColor(this.reflPrevColor, prevAlpha);
    this.renderer.shadowMap.enabled = prevShadowEnabled;
    this.scene.background = prevBackground;

    for (let i = 0; i < reflectables.length; i++) {
      reflectables[i].scale.y = scaleY[i];
      reflectables[i].position.y = posY[i];
    }
    for (let i = 0; i < mats.length; i++) {
      mats[i].side = sides[i];
    }
    for (let i = 0; i < hidden.length; i++) {
      hidden[i].visible = true;
    }
    reflectables.length = 0;
    hidden.length = 0;
    mats.length = 0;
    sides.length = 0;

    // Hand the fresh reflection + full-res drawing-buffer size to the water
    // shader so the screen-space UV lookup lines up exactly.
    const mesh = this.waterObject as THREE.Mesh | null;
    const material = mesh?.material as THREE.ShaderMaterial | undefined;
    if (material?.uniforms) {
      material.uniforms.uPlayerReflectionTex.value = this.playerReflectionRT.texture;
      this.renderer.getDrawingBufferSize(this.reflectionSize);
      (material.uniforms.uScreenResolution.value as THREE.Vector2).set(
        this.reflectionSize.x,
        this.reflectionSize.y,
      );
    }
  }

  private update(dt: number, elapsed: number): void {
    const state = this.input.getState();
    const screenPaused = this.startScreenActive || this.deathScreenActive;

    // Camera zoom (scroll in / out), paused while a modal or screen is open.
    const wheel = this.input.takeWheelDelta();
    if (wheel !== 0 && !this.dialogueOpen && !this.inventoryOpen && !screenPaused) {
      this.viewHeight = THREE.MathUtils.clamp(this.viewHeight * Math.exp(wheel * 0.0015), 9.0, 19.5);
      this.applyViewport();
    }

    // Combat feedback timers decay on wall-clock time even while hitstop holds.
    this.hitstopTimer = Math.max(0, this.hitstopTimer - dt);
    this.shakeTimer = Math.max(0, this.shakeTimer - dt);
    this.radiantBurstTimer = Math.max(0, this.radiantBurstTimer - dt);
    this.parryFlashTimer = Math.max(0, this.parryFlashTimer - dt);
    this.potionPulseTimer = Math.max(0, this.potionPulseTimer - dt);
    this.potionCooldown = Math.max(0, this.potionCooldown - dt);
    const punchDecay = Math.exp(-10 * dt);
    this.punchX *= punchDecay;
    this.punchZ *= punchDecay;

    if (this.deathScreenActive) {
      // Fully frozen: pause movement, AI, regen and menus while the overlay shows.
      this.drainGameplayInput();
      this.input.consumeHeal();
      this.input.consumeInventory();
    } else if (this.startScreenActive) {
      // Title screen: the world keeps breathing, but gameplay stays frozen.
      if (this.inventoryOpen) {
        this.updateInventory();
      } else {
        this.drainGameplayInput();
        this.input.consumeHeal();
        this.input.consumeInventory();
      }
    } else if (this.input.consumeInventory()) {
      // I / Tab toggles the inventory & quest screen.
      this.toggleInventory();
    } else if (this.dialogueOpen) {
      this.updateDialogue();
    } else if (this.inventoryOpen) {
      this.updateInventory();
    } else if (this.input.consumeCancel()) {
      // Esc opens the gear/quest/settings screen when no dialogue is active.
      this.toggleInventory();
    } else if (this.editorMode) {
      this.input.takeAttack();
      this.input.consumeHeal();
      this.panEditorCamera(dt, state);
    } else if (this.hitstopTimer <= 0) {
      this.updateGameplay(dt, state);
    }

    const ctx = this.frameCtx;
    ctx.dt = dt;
    ctx.elapsed = elapsed;
    ctx.playerPos.x = this.playerPos.x;
    ctx.playerPos.y = this.playerPos.y;
    ctx.input = state;
    ctx.corruption = this.progression.corruption / 100;
    ctx.virtue = this.progression.virtue / 100;

    for (let i = 0; i < this.layers.length; i++) {
      this.layers[i].update(ctx);
    }

    const burst =
      this.radiantBurstTimer > 0
        ? Math.pow(this.radiantBurstTimer / RADIANT_BURST_DURATION, 1.5)
        : 0;
    // Flask use adds a brief emerald-gold bloom pulse on top of any burst.
    const potionPulse = this.potionPulseTimer > 0 ? this.potionPulseTimer / POTION_PULSE_DURATION : 0;
    this.postProcess.setBurstGlow(Math.max(burst, potionPulse));

    const parryFlash =
      this.parryFlashTimer > 0 ? this.parryFlashTimer / PARRY_FLASH_DURATION : 0;
    this.postProcess.setParryFlash(parryFlash);
  }

  /** Modal dialogue: freeze the world and route E / Space / click to advance. */
  private updateDialogue(): void {
    const advance =
      this.input.takeAttack() ||
      this.input.consumeInteract() ||
      this.input.consumeDash();
    const cancel = this.input.consumeCancel();

    if (advance) {
      this.dialogueBox.advance();
    } else if (cancel) {
      this.dialogueBox.close();
    }

    // Drain the ability so a stray Q never fires on close.
    this.input.consumeLightAbility();

    if (!this.dialogueBox.isOpen) {
      this.dialogueOpen = false;
      this.drainGameplayInput();
      if (this.pendingRoninStart) {
        this.pendingRoninStart = false;
        this.startRoninFight();
      } else if (this.pendingRoninPhase2) {
        this.pendingRoninPhase2 = false;
        this.enemies.completeRoninPhase2Dialogue();
      }
    }
  }

  private drainGameplayInput(): void {
    this.input.takeAttack();
    this.input.consumeDash();
    this.input.consumeInteract();
    this.input.consumeLightAbility();
    this.input.consumeParry();
    this.input.consumeCancel();
  }

  /** Open/close the gear & quest screen (pauses the world like dialogue). */
  private toggleInventory(): void {
    if (this.dialogueOpen) return;
    this.inventoryOpen = !this.inventoryOpen;
    if (this.inventoryOpen) {
      this.inventoryModal.open();
    } else {
      this.inventoryModal.close();
    }
    this.drainGameplayInput();
  }

  /** Pause the world while the inventory is open; Esc closes it. */
  private updateInventory(): void {
    if (this.input.consumeCancel()) {
      this.inventoryOpen = false;
      this.inventoryModal.close();
      this.drainGameplayInput();
      return;
    }
    // Drain stray gameplay input so a queued swing / dash never fires on close.
    this.input.takeAttack();
    this.input.consumeDash();
    this.input.consumeInteract();
    this.input.consumeLightAbility();
    this.input.consumeParry();
  }

  private updateGameplay(dt: number, state: InputState): void {
    // Feed corruption to the stats for Blight Dash + move-speed bonuses.
    this.stats.corruption = this.progression.corruption;

    // Wire equipped gear into stats, the sword and enemy combat each frame.
    const combat = this.inventory.getCombatStats();
    this.stats.applyEquipment(combat.bonusMaxHp, combat.bonusMaxStamina, combat.damageReduction);
    this.weapon.setCombat(combat.reach, combat.arcHalfAngle);
    this.weapon.setTint(combat.weaponTint.r, combat.weaponTint.g, combat.weaponTint.b);
    this.weapon.setWeaponAsset(`weapon_${this.inventory.equippedWeaponId}` as WeaponAssetId);
    this.enemies.swordDamage = combat.swordDamage;

    // Sword swings: left click only.
    if (this.input.takeAttack()) {
      this.weapon.swing();
    }

    // Radiant Burst (Q).
    if (this.input.consumeLightAbility()) {
      this.tryRadiantBurst();
    }

    // Interact (E).
    if (this.input.consumeInteract()) {
      this.tryInteract();
    }

    // Parry (Right-Click).
    if (this.input.consumeParry()) {
      this.tryParry();
    }

    // Health Flask (R).
    if (this.input.consumeHeal()) {
      this.consumePotion();
    }

    this.radiantCooldown = Math.max(0, this.radiantCooldown - dt);
    this.parryCooldown = Math.max(0, this.parryCooldown - dt);

    const moving = Math.hypot(state.moveX, state.moveY) > 0.05;
    const wading = this.terrain ? this.terrain.isInRiver(this.playerPos.x, this.playerPos.y) : false;
    // Blight Dash skims the river: no slowdown and no cold-water damage.
    const blightSkim = this.stats.isDashing && this.stats.isBlightDash;
    const effWading = wading && !blightSkim;

    const canSprint = this.stats.update(dt, state.sprint, moving, effWading);
    this.stats.updateDash(dt);

    // Aim vector (world space) for dash direction + sword aim.
    const aim = this.computeAim(state);
    let aimX = aim.x;
    let aimY = aim.y;

    // Dash (Space).
    if (this.input.consumeDash()) {
      this.tryStartDash(state, aimX, aimY);
    }

    const sprinting = state.sprint && canSprint && !this.stats.isDashing;

    // Movement: dash overrides normal movement for its short duration.
    if (this.stats.isDashing) {
      this.playerPos.x += this.dashDirX * this.stats.dashSpeed * dt;
      this.playerPos.y += this.dashDirY * this.stats.dashSpeed * dt;
    } else {
      const speed =
        (sprinting ? 10 : 5.5) *
        (1 + this.stats.moveSpeedBonus) *
        combat.speedMultiplier *
        (effWading ? 0.45 : 1);
      this.playerPos.x += (state.moveX * speed + this.knockbackX) * dt;
      this.playerPos.y += (state.moveY * speed + this.knockbackY) * dt;
    }

    // Knockback velocity decays fast so the micro-shove snaps back to control.
    const knockDecay = Math.exp(-10 * dt);
    this.knockbackX *= knockDecay;
    this.knockbackY *= knockDecay;

    this.collision.resolve(this.playerPos, PLAYER_RADIUS);

    const worldRadius = this.activeTheme.id === 'act2_wheatfield' ? 36 : WORLD_BOUNDS;
    const distFromCenter = this.playerPos.length();
    if (distFromCenter > worldRadius) {
      this.playerPos.multiplyScalar(worldRadius / distFromCenter);
    }

    this.updateFollowCamera(dt, state.moveX);

    // Recompute aim against the settled camera for the sword + facing.
    const settled = this.computeAim(state);
    aimX = settled.x;
    aimY = settled.y;
    this.aimX = aimX;
    this.aimY = aimY;

    const playerGroundY = this.getPlayerGroundY();
    this.weapon.update(dt, aimX, aimY, this.playerPos.x, this.playerPos.y);
    this.player3D.setParrying(this.parryActiveTimer > 0);
    this.player3D.update(
      dt,
      state.moveX,
      state.moveY,
      sprinting,
      effWading,
      aimX,
      aimY,
      this.playerPos.x,
      this.playerPos.y,
      this.stats.isDashing,
      this.weapon.isSwinging,
      playerGroundY,
      this.weapon.swingProgress,
      this.weapon.parryProgress,
      this.stats.dashProgress,
      this.stats.staggerProgress,
    );

    // Enemy AI, sword/enemy hits and projectiles.
    this.enemies.update(dt);
    this.parryActiveTimer = Math.max(0, this.parryActiveTimer - dt);

    // The Ronin defeat beat (slow-mo + victory toast).
    if (
      this.activeTheme.id === 'act2_wheatfield' &&
      this.roninFightActive &&
      !this.enemies.hasAliveGroup('boss')
    ) {
      this.roninFightActive = false;
      this.triggerHitstop(0.25);
      this.hud.showToast('The Ronin lowers his blade.');
      this.hud.flashInventoryButton();
    }

    // Register death once, then hand off to the Death Screen.
    if (this.stats.isDead) {
      this.showDeathScreen();
      return;
    }

    // Act 1 quest: alley ambush -> survivors -> castle warden -> completed.
    this.updateQuest();

    this.updateInteractPrompt();
    const boss = this.enemies.getBoss();
    const bossIsRonin = boss?.assetId === 'the_ronin';
    const bossInRange =
      !!boss && Math.hypot(boss.x - this.playerPos.x, boss.y - this.playerPos.y) < BOSS_AGGRO_RANGE;
    const bossVisible = bossIsRonin ? bossInRange && boss.roninPhase !== 0 : bossInRange;
    const bossName = bossIsRonin ? 'THE RONIN' : 'CASTLE WARDEN';
    const bossSubtitle = bossIsRonin
      ? boss.roninPhase === 2
        ? '— Unsheathed'
        : '— Wandering Blade'
      : '— Blight Sentinel';

    const hs = this.hudStateScratch;
    hs.health = this.stats.health;
    hs.maxHealth = this.stats.maxHealth;
    hs.stamina = this.stats.stamina;
    hs.maxStamina = this.stats.maxStamina;
    hs.corruption = this.progression.corruption / 100;
    hs.virtue = this.progression.virtue / 100;
    hs.dashUnlocked = this.stats.isBlightDash;
    hs.dashReady = this.stats.dashReady;
    hs.dashCooldownFraction = this.stats.dashCooldownFraction;
    hs.dashCooldownSeconds = this.stats.dashCooldownRemaining;
    hs.radiantUnlocked = this.progression.virtue >= 25;
    hs.radiantReady =
      this.progression.virtue >= 25 &&
      this.radiantCooldown <= 0 &&
      this.stats.stamina >= RADIANT_STAMINA;
    hs.radiantCooldownFraction = this.radiantCooldown > 0 ? this.radiantCooldown / RADIANT_COOLDOWN : 0;
    hs.radiantCooldownSeconds = this.radiantCooldown;
    hs.parryReady = this.parryCooldown <= 0 && this.stats.stamina >= PARRY_STAMINA_COST;
    hs.parryCooldownFraction = this.parryCooldown > 0 ? this.parryCooldown / PARRY_COOLDOWN : 0;
    hs.parryCooldownSeconds = this.parryCooldown;
    hs.flaskCharges = this.stats.potions;
    hs.flaskMax = this.stats.maxPotions;
    hs.bossVisible = bossVisible;
    hs.bossName = bossName;
    hs.bossSubtitle = bossSubtitle;
    hs.bossHpFraction = boss ? boss.hp / boss.maxHp : 0;
    this.hud.update(hs);
    if (this.player3D.consumePortraitDirty()) {
      this.hud.drawPortrait(this.player3D.getPortraitPixels());
    }
  }

  /** Aim vector from the mouse cursor (world space), relative to the player (reuses scratch). */
  private computeAim(state: InputState): { x: number; y: number } {
    const world = this.ndcToWorld(state.mouseNdc.x, state.mouseNdc.y);
    this.aimScratch.x = world.x - this.playerPos.x;
    this.aimScratch.y = world.y - this.playerPos.y;
    return this.aimScratch;
  }

  /**
   * Track the tilted camera behind the player and move the moon light. Uses V2.2
   * exponential follow damping (`1 - exp(-11.5 * dt)`) with a tight rest snap so
   * the camera settles cleanly with the player without lingering sub-pixel crawl.
   */
  private updateFollowCamera(dt: number, moveX: number): void {
    const followDamp = 1 - Math.exp(-11.5 * dt);
    const dxF = this.playerPos.x - this.camFocus.x;
    const dyF = this.playerPos.y - this.camFocus.y;
    const playerSpeed = dt > 0 ? this.playerPos.distanceTo(this.prevPlayerPos) / dt : 0;
    this.prevPlayerPos.copy(this.playerPos);

    if (Math.hypot(dxF, dyF) < 0.0008 && playerSpeed < 0.01) {
      this.camFocus.copy(this.playerPos);
    } else {
      this.camFocus.x += dxF * followDamp;
      this.camFocus.y += dyF * followDamp;
    }

    const playerGroundY = this.getPlayerGroundY();
    const dyElev = playerGroundY - this.camFocusY;
    if (Math.abs(dyElev) < 0.0008) {
      this.camFocusY = playerGroundY;
    } else {
      this.camFocusY += dyElev * followDamp;
    }

    this.camera.position.set(
      this.camFocus.x,
      CAMERA_HEIGHT + this.camFocusY,
      -this.camFocus.y + CAMERA_BACK,
    );

    if (this.cameraLeanEnabled) {
      const leanDamp = 1 - Math.exp(-10 * dt);
      if (Math.abs(moveX - this.leanAmount) < 0.0008 && Math.abs(moveX) < 0.01) {
        this.leanAmount = 0;
      } else {
        this.leanAmount += (moveX - this.leanAmount) * leanDamp;
      }
      this.camera.position.x += this.leanAmount * 1.4;
    }

    if (this.shakeTimer > 0) {
      const amp = this.shakeIntensity * Math.min(1, this.shakeTimer / SHAKE_DURATION);
      this.camera.position.x += (Math.random() * 2 - 1) * amp;
      this.camera.position.z += (Math.random() * 2 - 1) * amp;
    }
    // Subtle directional punch from a successful parry.
    this.camera.position.x += this.punchX;
    this.camera.position.z += this.punchZ;
    this.camera.lookAt(this.camFocus.x, LOOK_HEIGHT + this.camFocusY, -this.camFocus.y);
    if (this.cameraLeanEnabled) {
      // Subtle banking roll into the strafe direction.
      this.camera.rotateZ(this.leanAmount * -0.05);
    }
    this.camera.updateMatrixWorld(true);

    this.updateKeyLightShadowCamera();
    this.lanternLight.position.set(this.playerPos.x, playerGroundY + 0.9, -this.playerPos.y);
  }

  /**
   * Snap the primary directional light's shadow frustum in light-view space to
   * exact shadow-map texel increments so shadows never crawl or shimmer as the
   * camera pans across the level.
   */
  private updateKeyLightShadowCamera(
    centerX = this.camFocus.x,
    centerY = this.camFocus.y,
  ): void {
    const shadowCam = this.moonLight.shadow.camera;
    const texelSizeX = (shadowCam.right - shadowCam.left) / this.moonLight.shadow.mapSize.x;
    const texelSizeY = (shadowCam.top - shadowCam.bottom) / this.moonLight.shadow.mapSize.y;
    this.shadowFwd.copy(this.sunOffset).normalize();
    this.shadowRight.crossVectors(this.worldUp, this.shadowFwd).normalize();
    this.shadowUp.crossVectors(this.shadowFwd, this.shadowRight).normalize();

    this.shadowCenter.set(centerX, 0, -centerY);
    const rSnap = Math.round(this.shadowCenter.dot(this.shadowRight) / texelSizeX) * texelSizeX;
    const uSnap = Math.round(this.shadowCenter.dot(this.shadowUp) / texelSizeY) * texelSizeY;
    const fSnap = Math.round(this.shadowCenter.dot(this.shadowFwd) / texelSizeX) * texelSizeX;

    this.moonLight.target.position
      .set(0, 0, 0)
      .addScaledVector(this.shadowRight, rSnap)
      .addScaledVector(this.shadowUp, uSnap)
      .addScaledVector(this.shadowFwd, fSnap);
    this.moonLight.position.copy(this.moonLight.target.position).add(this.sunOffset);
    this.moonLight.target.updateMatrixWorld(true);
    this.moonLight.updateMatrixWorld(true);
    this.moonLight.shadow.updateMatrices(this.moonLight);
  }

  /** Push the primary directional light's shadow map, projection matrix, and bias into GrassLayer each frame. */
  private syncGrassDirectionalShadow(): void {
    const count = this.grassShadowReceivers.length;
    if (count === 0) return;
    this.moonLight.shadow.updateMatrices(this.moonLight);
    const shadowTex = this.moonLight.shadow.map?.texture ?? null;
    const shadowMat = this.moonLight.shadow.matrix;
    const mapSize = this.moonLight.shadow.mapSize;
    const bias = this.moonLight.shadow.bias;
    for (let i = 0; i < count; i++) {
      this.grassShadowReceivers[i].setDirectionalShadow?.(shadowTex, shadowMat, mapSize, bias);
    }
  }

  /** Start a dash in the current WASD direction (or toward the mouse if still). */
  private tryStartDash(state: InputState, aimX: number, aimY: number): void {
    if (!this.stats.tryStartDash()) return;

    const moving = Math.hypot(state.moveX, state.moveY) > 0.05;
    let dx: number;
    let dy: number;
    if (moving) {
      dx = state.moveX;
      dy = state.moveY;
      const len = Math.hypot(dx, dy) || 1;
      dx /= len;
      dy /= len;
    } else {
      dx = aimX;
      dy = aimY;
      const len = Math.hypot(dx, dy);
      if (len < 0.001) {
        dx = 0;
        dy = 1;
      } else {
        dx /= len;
        dy /= len;
      }
    }
    this.dashDirX = dx;
    this.dashDirY = dy;
    this.levelManager?.triggerWaterSplash(this.playerPos.x, this.playerPos.y, dx, dy);
  }

  /** Radiant Burst: heal, stun + damage nearby enemies, flare the post-process. */
  private tryRadiantBurst(): void {
    if (this.radiantCooldown > 0) return;
    if (this.progression.virtue < 25) return;
    if (!this.stats.spendStamina(RADIANT_STAMINA)) return;

    this.radiantCooldown = RADIANT_COOLDOWN;
    this.stats.heal(RADIANT_HEAL);
    this.enemies.radiantBurst(
      this.playerPos.x,
      this.playerPos.y,
      RADIANT_RADIUS,
      RADIANT_DAMAGE,
      RADIANT_STUN_DURATION,
    );
    this.radiantBurstTimer = RADIANT_BURST_DURATION;
    this.hud.showToast('Radiant Burst!');
  }

  /** Right-click parry: open a short active guard window at a stamina cost. */
  private tryParry(): void {
    if (this.parryCooldown > 0) return;
    if (!this.stats.spendStamina(PARRY_STAMINA_COST)) return;

    this.parryActiveTimer = PARRY_WINDOW;
    this.parryCooldown = PARRY_COOLDOWN;
    this.weapon.parry();
  }

  /** Drive the Act 1 quest stage transitions (alley -> survivors -> castle). */
  private updateQuest(): void {
    // The Act 1 quest is harbor-only; Level 2 has no quest stages.
    if (this.activeTheme.id !== 'act1_harbor') return;

    const stage = this.progression.questStage;

    if (stage === 'alley_ambush') {
      const reachedClearing = Math.hypot(this.playerPos.x + 28, this.playerPos.y - 10) < 9;
      if (!this.enemies.hasAliveGroup('alley') || reachedClearing) {
        this.progression.questStage = 'speak_survivors';
        this.hud.showToast('The alley is clear — speak with the survivors in the clearing.');
        this.hud.flashInventoryButton();
      }
    } else if (stage === 'assault_castle') {
      if (!this.enemies.hasAliveGroup('boss')) {
        this.progression.questStage = 'completed';
        this.hud.showToast('The Castle Warden falls — the harbor is saved.');
        this.hud.flashInventoryButton();
      }
    }
  }

  /** Show a prompt for the nearest interactable within range, then act on E. */
  private updateInteractPrompt(): void {
    const lm = this.levelManager;
    if (!lm) {
      this.hud.setInteractPrompt(null);
      this.currentInteract = null;
      return;
    }

    let nearest: PlacedEntity | null = null;
    let bestDist = INTERACT_RANGE;
    for (const e of lm.getInteractableEntities()) {
      if (e.kind === 'node' && this.progression.absorbedNodeIds.has(e.id)) continue;
      if (e.kind === 'shrine' && this.progression.purifiedShrineIds.has(e.id)) continue;
      const d = Math.hypot(e.x - this.playerPos.x, e.y - this.playerPos.y);
      if (d <= bestDist) {
        bestDist = d;
        nearest = e;
      }
    }

    // The Ronin (pre-fight) can be spoken to before the duel starts.
    const ronin = this.enemies.getBoss();
    const roninNear =
      !!ronin &&
      ronin.assetId === 'the_ronin' &&
      ronin.roninPhase === 0 &&
      Math.hypot(ronin.x - this.playerPos.x, ronin.y - this.playerPos.y) <= INTERACT_RANGE;
    if (roninNear) {
      this.currentInteract = null;
      this.roninInteract = true;
      lm.setInteractableHighlight(null);
      this.hud.setInteractPrompt('[E] Speak — The Ronin');
      return;
    }
    this.roninInteract = false;

    this.currentInteract = nearest;
    lm.setInteractableHighlight(nearest ? nearest.id : null);
    if (nearest) {
      this.hud.setInteractPrompt(this.interactPromptFor(nearest));
    } else {
      this.hud.setInteractPrompt(null);
    }
  }

  private interactPromptFor(e: PlacedEntity): string {
    switch (e.kind) {
      case 'npc': {
        const speaker = this.progression.getDialogueLines(e.assetId).speaker;
        return `[E] Talk — ${speaker}`;
      }
      case 'node':
        return '[E] Absorb Poison Node (+Corruption / Blight Dash)';
      case 'shrine':
        return '[E] Purify Light Shrine (+Virtue / Radiant Burst)';
      default:
        return '[E] Interact';
    }
  }

  private tryInteract(): void {
    if (this.roninInteract) {
      this.openRoninDialogue();
      return;
    }

    const lm = this.levelManager;
    if (!lm || !this.currentInteract) return;
    const e = this.currentInteract;

    switch (e.kind) {
      case 'npc':
        this.openNpcDialogue(e);
        break;
      case 'node':
        if (this.progression.absorbPoisonNode(e.id)) {
          lm.absorbPoisonNode(e.id);
          this.hud.showToast('Absorbed Poison Node — the Blight surges within you.');
        }
        break;
      case 'shrine':
        if (this.progression.purifyLightShrine(e.id)) {
          lm.purifyShrine(e.id);
          this.hud.showToast('Light Shrine purified — warm light floods through you.');
        }
        break;
      default:
        break;
    }
  }

  private openNpcDialogue(e: PlacedEntity): void {
    const data = this.progression.getDialogueLines(e.assetId);
    this.dialogueBox.open(data);
    this.dialogueOpen = true;

    // Speaking with the Ferryman or Elder advances the survivors -> castle stage.
    if (this.progression.questStage === 'speak_survivors') {
      if (e.assetId === 'npc_ferryman' || e.assetId === 'npc_elder') {
        this.progression.questStage = 'assault_castle';
        this.hud.showToast('Follow the blighted river north across the bridge — defeat the Castle Warden.');
        this.hud.flashInventoryButton();
      }
    }
  }

  /** Open The Ronin's pre-fight dialogue; the duel begins when it closes. */
  private openRoninDialogue(): void {
    const data = this.progression.getDialogueLines('npc_ronin');
    this.dialogueBox.open(data);
    this.dialogueOpen = true;
    this.pendingRoninStart = true;
  }

  /** Mid-fight screen-freeze speech when the Ronin drops to half health. */
  public beginRoninPhase2Dialogue(): void {
    const data = this.progression.getDialogueLines('npc_ronin_phase2');
    this.dialogueBox.open(data);
    this.dialogueOpen = true;
    this.pendingRoninPhase2 = true;
    this.drainGameplayInput();
  }

  /** Gale pushback + phase-one transition for The Ronin after dialogue. */
  private startRoninFight(): void {
    const ronin = this.enemies.getBoss();
    if (!ronin) return;

    this.enemies.beginRoninFight();
    this.roninFightActive = true;

    // Strong decaying knockback shoves the player ~5.5 units back.
    const dx = this.playerPos.x - ronin.x;
    const dy = this.playerPos.y - ronin.y;
    const d = Math.hypot(dx, dy) || 1;
    this.applyPlayerKnockback((dx / d) * 55, (dy / d) * 55);

    // Golden-white shockwave ring + camera nudge + clash sound (no damage).
    this.enemies.spawnShockwave(ronin.x, ronin.y, 1.0, 0.95, 0.72);
    this.triggerCameraPunch(dx / d, dy / d, 0.5);
    this.triggerShake(0.3);
    this.playParryClang();
    this.hud.showToast('The Ronin accepts your challenge.');
  }

  // --- Screen / death / retry state ------------------------------------------

  /** Record the death context (e.g. the Ronin's pre-fight draw counter). */
  public setDeathContext(text: string): void {
    this.deathContext = text;
  }

  /** Open the Settings / Assets modal from the Title Screen. */
  private openModalFromTitle(tab: 'settings' | 'assets'): void {
    this.inventoryOpen = true;
    this.inventoryModal.openTo(tab);
  }

  /** Show the Death Screen with an optional death-context subtitle. */
  private showDeathScreen(): void {
    this.deathScreenActive = true;
    this.hud.setVisible(false);
    this.deathScreen.show(this.deathContext ?? undefined);
  }

  /** Retry the current level with full HP, stamina, flasks and fresh enemies. */
  public retryAttempt(): void {
    const data = this.levelManager?.getLevelData();
    if (!data) return;
    this.beginLevelLoad(data);
  }

  /** Return cleanly to the Title Screen (from Settings or the Death Screen). */
  public returnToTitle(): void {
    this.startScreenActive = true;
    this.deathScreenActive = false;
    this.deathScreen.hide();
    this.closeInventory();
    this.hud.setVisible(false);
    this.drainGameplayInput();
    this.startScreen.show();
  }

  // --- Health Flask ----------------------------------------------------------

  /** Consume a flask charge (R key): heal 45% max HP with visual/audio cues. */
  private consumePotion(): void {
    if (this.stats.potions <= 0) {
      this.hud.showToast('No flasks remaining');
      return;
    }
    if (this.potionCooldown > 0) return;
    if (this.stats.health >= this.stats.maxHealth) return; // don't waste a charge

    this.stats.potions -= 1;
    const before = this.stats.health;
    this.stats.heal(Math.round(this.stats.maxHealth * POTION_HEAL_FRACTION));
    const healed = Math.round(this.stats.health - before);

    this.potionCooldown = POTION_COOLDOWN;
    this.potionPulseTimer = POTION_PULSE_DURATION;
    this.triggerScreenFlash(0.12);
    this.playPotionChime();
    this.hud.showToast(`Flask used (+${healed} HP)`);
  }

  /** Soft two-tone chime for flask use (Web Audio, best-effort). */
  private playPotionChime(): void {
    try {
      if (!this.audioContext) {
        const Ctor =
          (window as { AudioContext?: typeof AudioContext }).AudioContext ??
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!Ctor) return;
        this.audioContext = new Ctor();
      }
      const ctx = this.audioContext;
      if (ctx.state === 'suspended') void ctx.resume();

      const now = ctx.currentTime;
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(0.2, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.55);
      gain.connect(ctx.destination);

      const freqs = [880, 1318.5];
      for (let i = 0; i < freqs.length; i++) {
        const osc = ctx.createOscillator();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freqs[i], now + i * 0.09);
        osc.connect(gain);
        osc.start(now + i * 0.09);
        osc.stop(now + i * 0.09 + 0.42);
      }
    } catch {
      // Audio is best-effort.
    }
  }

  // --- Playtest tuning -------------------------------------------------------

  public getTuning(): PlaytestTuning {
    return {
      maxHealth: this.stats.getBaseMaxHealth(),
      maxStamina: this.stats.getBaseMaxStamina(),
      healthRegen: this.stats.getHealthRegen(),
      staminaRegen: this.stats.getStaminaRegen(),
    };
  }

  public setMaxHealth(v: number): void {
    this.stats.setBaseMaxHealth(v);
    this.saveTuning();
  }

  public setMaxStamina(v: number): void {
    this.stats.setBaseMaxStamina(v);
    this.saveTuning();
  }

  public setHealthRegen(v: number): void {
    this.stats.setHealthRegen(v);
    this.saveTuning();
  }

  public setStaminaRegen(v: number): void {
    this.stats.setStaminaRegen(v);
    this.saveTuning();
  }

  public resetStats(): void {
    this.applyTuning({ ...DEFAULT_TUNING });
    this.saveTuning();
  }

  private applyTuning(tuning: PlaytestTuning): void {
    this.stats.setBaseMaxHealth(tuning.maxHealth);
    this.stats.setBaseMaxStamina(tuning.maxStamina);
    this.stats.setHealthRegen(tuning.healthRegen);
    this.stats.setStaminaRegen(tuning.staminaRegen);
  }

  private saveTuning(): void {
    try {
      localStorage.setItem(PLAYTEST_TUNING_KEY, JSON.stringify(this.getTuning()));
    } catch {
      // Storage unavailable.
    }
  }

  private loadTuning(): PlaytestTuning {
    try {
      const raw = localStorage.getItem(PLAYTEST_TUNING_KEY);
      if (!raw) return { ...DEFAULT_TUNING };
      const parsed = JSON.parse(raw) as Partial<PlaytestTuning>;
      return {
        maxHealth: typeof parsed.maxHealth === 'number' ? parsed.maxHealth : DEFAULT_TUNING.maxHealth,
        maxStamina: typeof parsed.maxStamina === 'number' ? parsed.maxStamina : DEFAULT_TUNING.maxStamina,
        healthRegen: typeof parsed.healthRegen === 'number' ? parsed.healthRegen : DEFAULT_TUNING.healthRegen,
        staminaRegen: typeof parsed.staminaRegen === 'number' ? parsed.staminaRegen : DEFAULT_TUNING.staminaRegen,
      };
    } catch {
      return { ...DEFAULT_TUNING };
    }
  }

  // --- Custom PNG assets & level loader --------------------------------------

  public registerCustomPng(asset: CustomPngAsset): void {
    AssetRegistry.registerCustomPng(asset);
  }

  public deleteCustomPng(id: string): void {
    AssetRegistry.removeCustomPng(id);
  }

  public exportLevelJson(): void {
    const data = this.levelManager?.exportLevelData();
    if (!data) return;
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${data.id}.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  }

  public loadLevelFromJson(json: string): { ok: boolean; error?: string; id?: string } {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      return { ok: false, error: 'Invalid JSON' };
    }
    if (!this.isLevelData(parsed)) {
      return { ok: false, error: 'Not a valid level file' };
    }
    this.levelManager?.addCustomLevel(parsed);
    this.beginLevelLoad(parsed);
    return { ok: true, id: parsed.id };
  }

  public getCustomLevels(): CustomLevelListItem[] {
    return (this.levelManager?.getCustomLevels() ?? []).map((lvl) => ({
      id: lvl.id,
      name: lvl.name,
    }));
  }

  private isLevelData(value: unknown): value is LevelData {
    if (typeof value !== 'object' || value === null) return false;
    const obj = value as Record<string, unknown>;
    return (
      typeof obj.id === 'string' &&
      typeof obj.terrainBase64 === 'string' &&
      Array.isArray(obj.entities)
    );
  }

  /** WASD/arrow panning across the world while the editor is active. */
  private panEditorCamera(dt: number, state: InputState): void {
    const panSpeed = 16;
    this.camera.position.x += state.moveX * panSpeed * dt;
    this.camera.position.z -= state.moveY * panSpeed * dt;
    const limit = 30;
    this.camera.position.x = THREE.MathUtils.clamp(this.camera.position.x, -limit, limit);
    this.camera.position.z = THREE.MathUtils.clamp(this.camera.position.z, -limit, limit);
    this.camera.lookAt(this.camera.position.x, LOOK_HEIGHT, this.camera.position.z - CAMERA_BACK);
    this.camera.updateMatrixWorld(true);
    this.updateKeyLightShadowCamera(this.camera.position.x, -(this.camera.position.z - CAMERA_BACK));
  }

  private onResize = (): void => {
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.25));
    this.renderer.setSize(w, h);
    this.applyViewport();
    this.postProcess.setSize(this.renderer);
    this.resizePlayerReflection();
  };

  public dispose(): void {
    if (this.rafId !== null) cancelAnimationFrame(this.rafId);
    window.removeEventListener('resize', this.onResize);
    this.input.dispose();
    this.player3D.dispose();
    this.weapon.dispose();
    this.hud.dispose();
    this.dialogueBox.dispose();
    this.inventoryModal.dispose();
    this.startScreen.dispose();
    this.deathScreen.dispose();
    for (const layer of this.layers) {
      layer.dispose();
    }
    this.postProcess.dispose();
    this.atlas.dispose();
    disposeProceduralNormals();
    this.playerReflectionRT.dispose();
    this.renderer.dispose();
  }
}
