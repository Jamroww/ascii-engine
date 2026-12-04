import * as THREE from 'three';
import { applyV2SurfacePatch, untrackV2Materials } from './ProceduralNormals';

export type RigAnimationState = 'idle' | 'run' | 'dash' | 'slash' | 'parry' | 'stagger';
export type RigHeadStyle = 'hood_visor' | 'helm' | 'kasa' | 'hood';

export interface RigStyleConfig {
  /** Overall character height multiplier (1.0 ~= 1.90 world units). */
  heightScale: number;
  /** Half-distance between shoulder pivots. */
  shoulderWidth: number;
  /** Torso silhouette width multiplier. */
  torsoWidth: number;
  /** Matte dark under-cloth / tunic / cloak hex color (default #131820). */
  clothColor: number;
  /** Bright metallic trim / pauldrons / visor / blade hex color (default #b8c8dc). */
  armorColor: number;
  /** Headwear silhouette style (reusable across Traveler, Ronin, and NPCs). */
  headStyle: RigHeadStyle;
  /** Asymmetric left shoulder pauldron scale (0 hides left pauldron). */
  leftPauldronScale: number;
  /** Asymmetric right shoulder pauldron scale (0 hides right pauldron). */
  rightPauldronScale: number;
  /** Trailing 3-segment cloak length multiplier (0 hides cloak). */
  cloakLength: number;
  /** Cloak width multiplier. */
  cloakWidth: number;
  /** Attach a warm emissive hip lantern to the pelvis belt. */
  hasHipLantern: boolean;
  /** Hip lantern glow hex color. */
  lanternColor: number;
  /** Attach a built-in tapered moonlit odachi directly inside rightHandSocket. */
  attachOdachi: boolean;
}

export const PLAYER_TRAVELER_RIG_STYLE: Readonly<RigStyleConfig> = {
  heightScale: 1.0,
  shoulderWidth: 0.25,
  torsoWidth: 1.0,
  clothColor: 0x131820,
  armorColor: 0xb8c8dc,
  headStyle: 'hood_visor',
  leftPauldronScale: 1.24, // Broader asymmetric shield-side silver pauldron
  rightPauldronScale: 0.86, // Sleeker sword-arm pauldron for full slash range
  cloakLength: 1.08,
  cloakWidth: 1.04,
  hasHipLantern: true,
  lanternColor: 0xff9900,
  attachOdachi: false,
};

export interface RigAnimationParams {
  dt: number;
  /** Normalized movement speed (0 = still, ~0.55 = walk, 1.0 = sprint, >1 = dash). */
  speedRatio: number;
  /** Signed yaw turn velocity in radians/sec (drives cloak centrifugal trail). */
  turnRate: number;
  state: RigAnimationState;
  /** Normalized 0..1 progress inside `slash`, `parry`, `dash`, or `stagger`. */
  stateProgress: number;
  /** Optional lower-body travel yaw offset relative to upper-body aim (radians). */
  legsYawOffset?: number;
}

export interface ArticulatedRigJoints {
  root: THREE.Group;
  pelvis: THREE.Group;
  torso: THREE.Group;
  neck: THREE.Group;
  head: THREE.Group;
  leftShoulder: THREE.Group;
  leftElbow: THREE.Group;
  leftHandSocket: THREE.Group;
  rightShoulder: THREE.Group;
  rightElbow: THREE.Group;
  rightHandSocket: THREE.Group;
  /** Child of rightHandSocket oriented identically to legacy weaponSocket for Weapon.ts. */
  weaponMount: THREE.Group;
  bladeBaseAnchor: THREE.Object3D;
  bladeTipAnchor: THREE.Object3D;
  leftHip: THREE.Group;
  leftKnee: THREE.Group;
  leftFoot: THREE.Group;
  rightHip: THREE.Group;
  rightKnee: THREE.Group;
  rightFoot: THREE.Group;
  cloakUpper: THREE.Group;
  cloakMid: THREE.Group;
  cloakLower: THREE.Group;
}

// ============================================================================
// SHARED GEOMETRY CACHE (allocated once, reused by Player, Portrait, Ronin & NPCs)
// ============================================================================

interface SharedRigGeometries {
  pelvis: THREE.BufferGeometry;
  belt: THREE.BufferGeometry;
  beltBuckle: THREE.BufferGeometry;
  tunicSkirtFront: THREE.BufferGeometry;
  tunicSkirtBack: THREE.BufferGeometry;
  torso: THREE.BufferGeometry;
  chestPlate: THREE.BufferGeometry;
  gorgetCollar: THREE.BufferGeometry;
  neck: THREE.BufferGeometry;
  headCore: THREE.BufferGeometry;
  hoodShell: THREE.BufferGeometry;
  hoodPeak: THREE.BufferGeometry;
  visorBrow: THREE.BufferGeometry;
  helmDome: THREE.BufferGeometry;
  helmCrest: THREE.BufferGeometry;
  kasaCone: THREE.BufferGeometry;
  pauldronDome: THREE.BufferGeometry;
  pauldronRim: THREE.BufferGeometry;
  upperArm: THREE.BufferGeometry;
  forearm: THREE.BufferGeometry;
  vambraceTrim: THREE.BufferGeometry;
  hand: THREE.BufferGeometry;
  thigh: THREE.BufferGeometry;
  shin: THREE.BufferGeometry;
  greavePlate: THREE.BufferGeometry;
  foot: THREE.BufferGeometry;
  cloakUpper: THREE.BufferGeometry;
  cloakMid: THREE.BufferGeometry;
  cloakLower: THREE.BufferGeometry;
  cloakClasp: THREE.BufferGeometry;
  lanternCap: THREE.BufferGeometry;
  lanternCore: THREE.BufferGeometry;
  odachiPommel: THREE.BufferGeometry;
  odachiGrip: THREE.BufferGeometry;
  odachiGuard: THREE.BufferGeometry;
  odachiBlade: THREE.BufferGeometry;
  odachiFuller: THREE.BufferGeometry;
  odachiTip: THREE.BufferGeometry;
}

let cachedGeos: SharedRigGeometries | null = null;

function createShiftedGeo<T extends THREE.BufferGeometry>(
  geo: T,
  tx: number,
  ty: number,
  tz: number,
): T {
  geo.translate(tx, ty, tz);
  return geo;
}

function createTaperedPanel(
  topW: number,
  botW: number,
  height: number,
  depth: number,
): THREE.BufferGeometry {
  const geo = new THREE.BoxGeometry(1, height, depth, 1, 1, 1);
  const pos = geo.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const w = y > 0 ? topW : botW;
    pos.setX(i, x * w);
  }
  // Pivot cleanly at top hinge y = 0, extending downward along -Y.
  geo.translate(0, -height * 0.5, 0);
  pos.needsUpdate = true;
  geo.computeVertexNormals();
  return geo;
}

function getSharedRigGeometries(): SharedRigGeometries {
  if (cachedGeos) return cachedGeos;

  // Tapered moonlit odachi blade extruded along +Y from hilt base.
  const bladeShape = new THREE.Shape();
  bladeShape.moveTo(-0.048, 0);
  bladeShape.lineTo(0.056, 0);
  bladeShape.lineTo(0.042, 0.92);
  bladeShape.lineTo(0.012, 1.18);
  bladeShape.lineTo(-0.022, 0.98);
  bladeShape.closePath();
  const odachiBlade = new THREE.ExtrudeGeometry(bladeShape, {
    depth: 0.036,
    bevelEnabled: false,
  });
  odachiBlade.translate(0, 0.44, -0.018);

  cachedGeos = {
    pelvis: createShiftedGeo(new THREE.CylinderGeometry(0.16, 0.19, 0.22, 8), 0, 0.02, 0),
    belt: createShiftedGeo(new THREE.CylinderGeometry(0.195, 0.205, 0.075, 8), 0, 0.11, 0),
    beltBuckle: createShiftedGeo(new THREE.BoxGeometry(0.11, 0.095, 0.06), 0, 0.11, 0.19),
    tunicSkirtFront: createTaperedPanel(0.26, 0.34, 0.30, 0.05),
    tunicSkirtBack: createTaperedPanel(0.28, 0.36, 0.32, 0.05),
    torso: createShiftedGeo(new THREE.CylinderGeometry(0.22, 0.155, 0.44, 8), 0, 0.22, 0),
    chestPlate: createShiftedGeo(new THREE.BoxGeometry(0.32, 0.24, 0.23), 0, 0.28, 0.04),
    gorgetCollar: createShiftedGeo(new THREE.CylinderGeometry(0.135, 0.185, 0.09, 8), 0, 0.43, 0.01),
    neck: createShiftedGeo(new THREE.CylinderGeometry(0.068, 0.084, 0.11, 6), 0, 0.04, 0),
    headCore: createShiftedGeo(new THREE.SphereGeometry(0.135, 10, 8), 0, 0.11, 0.01),
    hoodShell: createShiftedGeo(new THREE.SphereGeometry(0.175, 10, 8), 0, 0.13, -0.02),
    hoodPeak: createShiftedGeo(new THREE.ConeGeometry(0.135, 0.28, 7), 0, 0.25, -0.11),
    visorBrow: createShiftedGeo(new THREE.BoxGeometry(0.23, 0.068, 0.14), 0, 0.135, 0.11),
    helmDome: createShiftedGeo(new THREE.SphereGeometry(0.165, 10, 8), 0, 0.13, 0.0),
    helmCrest: createShiftedGeo(new THREE.BoxGeometry(0.045, 0.12, 0.26), 0, 0.26, -0.02),
    kasaCone: createShiftedGeo(new THREE.ConeGeometry(0.46, 0.18, 12), 0, 0.26, 0.0),
    pauldronDome: createShiftedGeo(
      new THREE.SphereGeometry(0.14, 9, 6, 0, Math.PI * 2, 0, Math.PI * 0.62),
      0,
      0.01,
      0,
    ),
    pauldronRim: createShiftedGeo(new THREE.CylinderGeometry(0.135, 0.155, 0.05, 8), 0, -0.03, 0),
    upperArm: createShiftedGeo(new THREE.CylinderGeometry(0.072, 0.06, 0.27, 7), 0, -0.135, 0),
    forearm: createShiftedGeo(new THREE.CylinderGeometry(0.06, 0.05, 0.25, 7), 0, -0.125, 0),
    vambraceTrim: createShiftedGeo(new THREE.BoxGeometry(0.095, 0.17, 0.095), 0, -0.14, 0.015),
    hand: createShiftedGeo(new THREE.BoxGeometry(0.082, 0.092, 0.092), 0, -0.03, 0.01),
    thigh: createShiftedGeo(new THREE.CylinderGeometry(0.095, 0.074, 0.39, 7), 0, -0.195, 0),
    shin: createShiftedGeo(new THREE.CylinderGeometry(0.072, 0.056, 0.39, 7), 0, -0.195, 0),
    greavePlate: createShiftedGeo(new THREE.BoxGeometry(0.098, 0.25, 0.095), 0, -0.18, 0.035),
    foot: createShiftedGeo(new THREE.BoxGeometry(0.105, 0.088, 0.22), 0, -0.035, 0.055),
    cloakUpper: createTaperedPanel(0.42, 0.48, 0.34, 0.045),
    cloakMid: createTaperedPanel(0.48, 0.56, 0.36, 0.042),
    cloakLower: createTaperedPanel(0.56, 0.64, 0.36, 0.038),
    cloakClasp: createShiftedGeo(new THREE.BoxGeometry(0.14, 0.06, 0.06), 0, -0.02, 0.02),
    lanternCap: createShiftedGeo(new THREE.CylinderGeometry(0.048, 0.065, 0.055, 6), 0, 0, 0),
    lanternCore: new THREE.DodecahedronGeometry(0.064, 0),
    odachiPommel: createShiftedGeo(new THREE.CylinderGeometry(0.048, 0.056, 0.07, 6), 0, 0.035, 0),
    odachiGrip: createShiftedGeo(new THREE.CylinderGeometry(0.034, 0.038, 0.34, 6), 0, 0.22, 0),
    odachiGuard: createShiftedGeo(new THREE.BoxGeometry(0.24, 0.055, 0.12), 0, 0.41, 0),
    odachiBlade,
    odachiFuller: createShiftedGeo(new THREE.BoxGeometry(0.034, 0.78, 0.046), -0.008, 0.84, 0),
    odachiTip: createShiftedGeo(new THREE.ConeGeometry(0.032, 0.24, 4), 0.005, 1.56, 0),
  };

  return cachedGeos;
}

// ============================================================================
// ASCII-READABLE HIGH-CONTRAST MATERIALS (V2.2 NORMAL MAPS + SPECULAR SHOULDER)
// ============================================================================

/**
 * Inject a soft highlight shoulder on character materials so metallic silver trim
 * (#b8c8dc) gleams crisply at 2x ASCII density without popping into harsh white.
 */
function applyCharacterSpecularShoulder(mat: THREE.MeshPhongMaterial): void {
  const prevCompile = mat.onBeforeCompile;
  const prevKey = mat.customProgramCacheKey;
  mat.customProgramCacheKey = () => `${prevKey.call(mat)}|v22-char-shoulder`;
  mat.onBeforeCompile = (shader, renderer) => {
    prevCompile.call(mat, shader, renderer);
    const snippet = `
      {
        float cLum = dot(max(outgoingLight, vec3(0.0)), vec3(0.299, 0.587, 0.114));
        if (cLum > 0.001) {
          float capped = cLum / (1.0 + cLum * 0.38);
          outgoingLight *= min(1.0, capped / cLum);
        }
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

function createRigMaterials(style: Readonly<RigStyleConfig>): {
  clothMat: THREE.MeshPhongMaterial;
  armorMat: THREE.MeshPhongMaterial;
  lanternMat: THREE.MeshPhongMaterial | null;
} {
  // 1. Matte dark under-cloth / cloak (#131820) for crisp dark silhouette framing.
  const clothMat = new THREE.MeshPhongMaterial({
    color: style.clothColor,
    specular: 0x2c3646,
    shininess: 8,
    flatShading: false,
  });
  applyV2SurfacePatch(clothMat, {
    normalKind: 'armor',
    normalScale: 0.65,
    isCharacter: true,
  });
  applyCharacterSpecularShoulder(clothMat);

  // 2. Brighter silver-steel trim / pauldrons / visor / blade (#b8c8dc) for clear 2x ASCII contrast.
  const armorMat = new THREE.MeshPhongMaterial({
    color: style.armorColor,
    specular: 0xd8e6f8,
    shininess: 26,
    flatShading: false,
  });
  applyV2SurfacePatch(armorMat, {
    normalKind: 'armor',
    normalScale: 1.12,
    isCharacter: true,
  });
  applyCharacterSpecularShoulder(armorMat);

  const lanternMat = style.hasHipLantern
    ? new THREE.MeshPhongMaterial({
        color: style.lanternColor,
        emissive: style.lanternColor,
        specular: 0x000000,
        shininess: 0,
        flatShading: false,
      })
    : null;

  return { clothMat, armorMat, lanternMat };
}

/**
 * Build a sleek tapered moonlit longsword / odachi backed by the shared rig geometry cache.
 * Can be mounted directly into `rightHandSocket` / `Weapon.handPivot`.
 */
export function createMoonlitOdachiModel(
  bladeColor = 0xb8c8dc,
  hiltColor = 0x131820,
): THREE.Group {
  const g = getSharedRigGeometries();
  const root = new THREE.Group();
  root.name = 'weapon_moonlit_odachi';

  const bladeMat = new THREE.MeshStandardMaterial({
    color: bladeColor,
    roughness: 0.34,
    metalness: 0.32,
    flatShading: true,
  });
  const hiltMat = new THREE.MeshStandardMaterial({
    color: hiltColor,
    roughness: 0.82,
    metalness: 0.14,
    flatShading: true,
  });

  const add = (geo: THREE.BufferGeometry, mat: THREE.Material): void => {
    const m = new THREE.Mesh(geo, mat);
    m.castShadow = true;
    m.userData.sharedGeometry = true;
    root.add(m);
  };

  add(g.odachiPommel, bladeMat);
  add(g.odachiGrip, hiltMat);
  add(g.odachiGuard, bladeMat);
  add(g.odachiBlade, bladeMat);
  add(g.odachiFuller, hiltMat);
  add(g.odachiTip, bladeMat);

  return root;
}

// ============================================================================
// ARTICULATED RIG CONTROLLER (ZERO PER-FRAME ALLOCATIONS)
// ============================================================================

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

export class ArticulatedRig {
  public readonly joints: ArticulatedRigJoints;
  public readonly root: THREE.Group;
  public readonly style: Readonly<RigStyleConfig>;

  private readonly ownedMaterials: THREE.Material[];
  private readonly pelvisBaseY: number;

  // Procedural locomotion & secondary cloak state (all scalar primitives — zero allocations).
  private elapsed = 0;
  private stridePhase = 0;
  private runBlend = 0;
  private smoothedLegsYaw = 0;
  private torsoPitch = 0;
  private torsoYaw = 0;
  private torsoRoll = 0;
  private headPitch = 0;
  private headYaw = 0;

  private lShoulderX = 0;
  private lShoulderY = 0;
  private lShoulderZ = 0;
  private lElbowX = 0;

  private rShoulderX = 0;
  private rShoulderY = 0;
  private rShoulderZ = 0;
  private rElbowX = 0;
  private rHandX = 0;
  private rHandY = 0;
  private rHandZ = 0;

  private cloakPitch0 = 0.08;
  private cloakPitch1 = 0.06;
  private cloakPitch2 = 0.05;
  private cloakYaw0 = 0;
  private cloakYaw1 = 0;
  private cloakYaw2 = 0;

  constructor(
    joints: ArticulatedRigJoints,
    style: Readonly<RigStyleConfig>,
    ownedMaterials: THREE.Material[],
    pelvisBaseY: number,
  ) {
    this.joints = joints;
    this.root = joints.root;
    this.style = style;
    this.ownedMaterials = ownedMaterials;
    this.pelvisBaseY = pelvisBaseY;
  }

  /**
   * Drive hierarchical limb animation and 3-segment damped cloak physics.
   * Performs ZERO heap allocations.
   */
  public updateAnimation(params: Readonly<RigAnimationParams>): void {
    const dt = params.dt > 0 ? Math.min(params.dt, 0.05) : 1 / 60;
    this.elapsed += dt;

    const speedRatio = clamp(params.speedRatio, 0, 2.2);
    const turnRate = clamp(params.turnRate, -12, 12);
    const state = params.state;
    const progress = clamp(params.stateProgress, 0, 1);
    const legsYawTarget = params.legsYawOffset ?? 0;

    const j = this.joints;
    const dampFast = 1 - Math.exp(-18 * dt);
    const dampMed = 1 - Math.exp(-12 * dt);

    const moving = speedRatio > 0.05 && state !== 'dash' && state !== 'stagger';
    const targetRunBlend = moving ? clamp(speedRatio, 0, 1) : 0;
    this.runBlend += (targetRunBlend - this.runBlend) * dampMed;

    if (moving) {
      // Snappy stride cadence scaling smoothly from walk (~8.5) to sprint (~13.5).
      this.stridePhase += dt * (7.2 + clamp(speedRatio, 0, 1.3) * 6.4);
    }

    this.smoothedLegsYaw += (legsYawTarget - this.smoothedLegsYaw) * dampMed;

    const swing = Math.sin(this.stridePhase);
    const cosSwing = Math.cos(this.stridePhase);
    const rb = this.runBlend;

    // ------------------------------------------------------------------
    // 1. LOWER BODY (Pelvis + Legs + Knees + Feet)
    // ------------------------------------------------------------------
    const idleBreath = Math.sin(this.elapsed * 2.1);
    let pelvisYOffset = idleBreath * 0.014 * (1 - rb) + Math.abs(cosSwing) * 0.055 * rb;
    let pelvisYaw = this.smoothedLegsYaw + swing * 0.11 * rb;
    let lHipX = -swing * 0.72 * rb - 0.08 * (1 - rb);
    let rHipX = swing * 0.72 * rb + 0.10 * (1 - rb);
    let lKneeX = Math.max(0, Math.sin(this.stridePhase - 0.35)) * 1.02 * rb + 0.14 * (1 - rb);
    let rKneeX = Math.max(0, -Math.sin(this.stridePhase - 0.35)) * 1.02 * rb + 0.14 * (1 - rb);
    let lFootX = -lKneeX * 0.35;
    let rFootX = -rKneeX * 0.35;

    if (state === 'dash') {
      // Deep athletic forward lunge during dash.
      const lunge = Math.sin(progress * Math.PI);
      pelvisYOffset = -0.14 - lunge * 0.04;
      pelvisYaw = this.smoothedLegsYaw * 0.5;
      lHipX = -0.78;
      rHipX = 0.68;
      lKneeX = 0.65;
      rKneeX = 0.88;
      lFootX = 0.15;
      rFootX = -0.3;
    } else if (state === 'parry') {
      // Rooted wide combat brace stance.
      pelvisYOffset = -0.06;
      pelvisYaw = -0.18;
      lHipX = -0.26;
      rHipX = 0.24;
      lKneeX = 0.34;
      rKneeX = 0.32;
      lFootX = -0.08;
      rFootX = -0.08;
    } else if (state === 'stagger') {
      // Recoil step back.
      const recoil = Math.sin(progress * Math.PI);
      pelvisYOffset = -0.07 * recoil;
      lHipX = 0.22 * recoil;
      rHipX = -0.18 * recoil;
      lKneeX = 0.32 * recoil;
      rKneeX = 0.28 * recoil;
    }

    j.pelvis.position.y = this.pelvisBaseY + pelvisYOffset;
    j.pelvis.rotation.y = pelvisYaw;
    j.leftHip.rotation.x = lHipX;
    j.rightHip.rotation.x = rHipX;
    j.leftKnee.rotation.x = lKneeX;
    j.rightKnee.rotation.x = rKneeX;
    j.leftFoot.rotation.x = lFootX;
    j.rightFoot.rotation.x = rFootX;

    // ------------------------------------------------------------------
    // 2. UPPER BODY TARGETS (Torso, Head, Arms, Weapon Hand Socket)
    // ------------------------------------------------------------------
    // Base idle / run targets: blade held low and slightly angled at the right side.
    let tPitch = (0.04 + idleBreath * 0.025) * (1 - rb) + 0.22 * rb;
    let tYaw = -pelvisYaw - swing * 0.15 * rb;
    let tRoll = -swing * 0.04 * rb;
    let hPitch = -tPitch * 0.45;
    let hYaw = 0;

    let lsX = swing * 0.58 * rb + 0.08 * (1 - rb);
    let lsY = 0.0;
    let lsZ = 0.14 * (1 - rb) + 0.10 * rb;
    let leX = -Math.max(0, -Math.sin(this.stridePhase - 0.75)) * 0.65 * rb - 0.24;

    // Right arm carries the blade low and slightly angled forward-right in idle/run.
    let rsX = -swing * 0.32 * rb - 0.18 * (1 - rb) - 0.12 * rb;
    let rsY = -0.14;
    let rsZ = -0.18;
    let reX = -0.36 - 0.18 * rb;
    let rhX = 0.16;
    let rhY = -0.22;
    let rhZ = 0.18;

    let poseDamp = dampMed;
    let cloakExtraPitch = 0;
    let cloakExtraYaw = 0;

    if (state === 'dash') {
      // Deep forward lunge, arms swept cleanly back behind the shoulders.
      tPitch = 0.44;
      tYaw = -pelvisYaw * 0.6;
      tRoll = 0;
      hPitch = -0.26;
      lsX = 0.78;
      lsZ = 0.26;
      leX = -0.22;
      rsX = 0.82;
      rsY = -0.2;
      rsZ = -0.32;
      reX = -0.18;
      rhX = 0.35;
      rhY = -0.35;
      rhZ = 0.1;
      poseDamp = dampFast;
      cloakExtraPitch = 0.52;
    } else if (state === 'slash') {
      // Distinct 3-phase articulated sword swing:
      //   0.00..0.25 Windup: torso coiled right, right arm pulled back & up.
      //   0.25..0.65 Active arc: explosive torso twist + sweeping blade follow-through.
      //   0.65..1.00 Recovery: smooth return to guard.
      poseDamp = 1 - Math.exp(-32 * dt);
      if (progress < 0.25) {
        const u = smoothstep(0, 0.25, progress);
        tPitch = lerp(0.14, 0.20, u);
        tYaw = -pelvisYaw + lerp(0, -0.68, u);
        tRoll = lerp(0, -0.10, u);
        hYaw = lerp(0, 0.42, u);

        rsX = lerp(-0.22, -0.78, u);
        rsY = lerp(-0.14, -0.72, u);
        rsZ = lerp(-0.18, -0.68, u);
        reX = lerp(-0.36, -0.92, u);
        rhX = lerp(0.16, -0.30, u);
        rhY = lerp(-0.22, -0.58, u);
        rhZ = lerp(0.18, -0.45, u);

        lsX = lerp(0.08, -0.48, u);
        lsZ = lerp(0.14, 0.34, u);
        leX = lerp(-0.24, -0.72, u);
        cloakExtraYaw = -0.28 * u;
      } else if (progress < 0.65) {
        const u = smoothstep(0.25, 0.65, progress);
        tPitch = lerp(0.20, 0.30, u);
        tYaw = -pelvisYaw + lerp(-0.68, 0.88, u);
        tRoll = lerp(-0.10, 0.14, u);
        hYaw = lerp(0.42, -0.48, u);

        rsX = lerp(-0.78, -1.18, u);
        rsY = lerp(-0.72, 1.05, u);
        rsZ = lerp(-0.68, 0.28, u);
        reX = lerp(-0.92, -0.18, u);
        rhX = lerp(-0.30, 0.12, u);
        rhY = lerp(-0.58, 0.72, u);
        rhZ = lerp(-0.45, 0.65, u);

        lsX = lerp(-0.48, 0.56, u);
        lsZ = lerp(0.34, 0.28, u);
        leX = lerp(-0.72, -0.35, u);
        cloakExtraPitch = 0.24 * Math.sin(u * Math.PI);
        cloakExtraYaw = lerp(-0.28, 0.45, u);
      } else {
        const u = smoothstep(0.65, 1.0, progress);
        tPitch = lerp(0.30, 0.12, u);
        tYaw = -pelvisYaw + lerp(0.88, 0.0, u);
        tRoll = lerp(0.14, 0.0, u);
        hYaw = lerp(-0.48, 0.0, u);

        rsX = lerp(-1.18, -0.22, u);
        rsY = lerp(1.05, -0.14, u);
        rsZ = lerp(0.28, -0.18, u);
        reX = lerp(-0.18, -0.38, u);
        rhX = lerp(0.12, 0.16, u);
        rhY = lerp(0.72, -0.22, u);
        rhZ = lerp(0.65, 0.18, u);

        lsX = lerp(0.56, 0.08, u);
        lsZ = lerp(0.28, 0.14, u);
        leX = lerp(-0.35, -0.24, u);
        cloakExtraYaw = lerp(0.45, 0.0, u);
      }
    } else if (state === 'parry') {
      // Shoulders squared, weapon snapped diagonally across chest guard.
      poseDamp = 1 - Math.exp(-28 * dt);
      const brace = Math.sin(clamp(progress, 0, 1) * Math.PI);
      tPitch = 0.12 + brace * 0.06;
      tYaw = -pelvisYaw + 0.18;
      tRoll = -0.05;
      hPitch = -0.08;
      hYaw = -0.14;

      rsX = -1.08;
      rsY = 0.56;
      rsZ = 0.12;
      reX = -0.92;
      rhX = -0.25;
      rhY = 0.48;
      rhZ = 0.92; // Diagonal chest guard angle

      lsX = -0.88;
      lsY = -0.42;
      lsZ = -0.08;
      leX = -0.96;
      cloakExtraPitch = 0.14 * brace;
    } else if (state === 'stagger') {
      // Recoil lean backward with arms splayed wide.
      poseDamp = 1 - Math.exp(-24 * dt);
      const recoil = Math.sin(clamp(progress, 0, 1) * Math.PI);
      tPitch = -0.34 * recoil;
      tYaw = -pelvisYaw;
      tRoll = 0.08 * recoil;
      hPitch = -0.24 * recoil;

      lsX = -0.45 * recoil;
      lsZ = 0.85 * recoil;
      leX = -0.18;
      rsX = -0.42 * recoil;
      rsY = -0.25 * recoil;
      rsZ = -0.88 * recoil;
      reX = -0.18;
      cloakExtraPitch = -0.12 * recoil;
    }

    // Smooth scalar damping into joints.
    this.torsoPitch += (tPitch - this.torsoPitch) * poseDamp;
    this.torsoYaw += (tYaw - this.torsoYaw) * poseDamp;
    this.torsoRoll += (tRoll - this.torsoRoll) * poseDamp;
    this.headPitch += (hPitch - this.headPitch) * poseDamp;
    this.headYaw += (hYaw - this.headYaw) * poseDamp;

    this.lShoulderX += (lsX - this.lShoulderX) * poseDamp;
    this.lShoulderY += (lsY - this.lShoulderY) * poseDamp;
    this.lShoulderZ += (lsZ - this.lShoulderZ) * poseDamp;
    this.lElbowX += (leX - this.lElbowX) * poseDamp;

    this.rShoulderX += (rsX - this.rShoulderX) * poseDamp;
    this.rShoulderY += (rsY - this.rShoulderY) * poseDamp;
    this.rShoulderZ += (rsZ - this.rShoulderZ) * poseDamp;
    this.rElbowX += (reX - this.rElbowX) * poseDamp;
    this.rHandX += (rhX - this.rHandX) * poseDamp;
    this.rHandY += (rhY - this.rHandY) * poseDamp;
    this.rHandZ += (rhZ - this.rHandZ) * poseDamp;

    j.torso.rotation.set(this.torsoPitch, this.torsoYaw, this.torsoRoll);
    j.head.rotation.set(this.headPitch, this.headYaw, 0);

    j.leftShoulder.rotation.set(this.lShoulderX, this.lShoulderY, this.lShoulderZ);
    j.leftElbow.rotation.x = this.lElbowX;

    j.rightShoulder.rotation.set(this.rShoulderX, this.rShoulderY, this.rShoulderZ);
    j.rightElbow.rotation.x = this.rElbowX;
    j.rightHandSocket.rotation.set(this.rHandX, this.rHandY, this.rHandZ);

    // ------------------------------------------------------------------
    // 3. 3-SEGMENT DAMPED CLOAK PHYSICS (Cascading cloth lag & wind sway)
    // ------------------------------------------------------------------
    const windWave =
      Math.sin(this.elapsed * 2.4) * 0.045 + Math.sin(this.elapsed * 4.1 + 1.2) * 0.022;
    const speedLift = clamp(speedRatio * 0.36, 0, 0.56);
    const flutter = Math.sin(this.elapsed * (6.0 + speedRatio * 7.5)) * 0.055 * clamp(speedRatio, 0, 1.4);

    // Upper panel responds fastest; mid and lower panels cascade with softer damping for fluid lag.
    const targetPitch0 = clamp(0.08 + speedLift + cloakExtraPitch + windWave, -0.05, 1.05);
    const targetPitch1 = clamp(0.04 + speedLift * 0.42 + cloakExtraPitch * 0.55 + flutter + windWave * 1.2, -0.18, 0.72);
    const targetPitch2 = clamp(0.02 + speedLift * 0.30 + cloakExtraPitch * 0.38 - flutter * 0.85 + windWave * 1.4, -0.22, 0.62);

    const turnTrail = clamp(-turnRate * 0.055, -0.45, 0.45);
    const windYaw = Math.cos(this.elapsed * 1.85) * 0.035;
    const targetYaw0 = clamp(turnTrail * 0.55 + cloakExtraYaw * 0.55 + windYaw, -0.48, 0.48);
    const targetYaw1 = clamp(turnTrail * 0.75 + cloakExtraYaw * 0.45 + windYaw * 1.3, -0.52, 0.52);
    const targetYaw2 = clamp(turnTrail * 0.90 + cloakExtraYaw * 0.35 + windYaw * 1.5, -0.58, 0.58);

    const k0 = 1 - Math.exp(-13.5 * dt);
    const k1 = 1 - Math.exp(-8.5 * dt);
    const k2 = 1 - Math.exp(-5.8 * dt);

    this.cloakPitch0 += (targetPitch0 - this.cloakPitch0) * k0;
    this.cloakPitch1 += (targetPitch1 - this.cloakPitch1) * k1;
    this.cloakPitch2 += (targetPitch2 - this.cloakPitch2) * k2;

    this.cloakYaw0 += (targetYaw0 - this.cloakYaw0) * k0;
    this.cloakYaw1 += (targetYaw1 - this.cloakYaw1) * k1;
    this.cloakYaw2 += (targetYaw2 - this.cloakYaw2) * k2;

    j.cloakUpper.rotation.set(this.cloakPitch0, this.cloakYaw0, -this.cloakYaw0 * 0.32);
    j.cloakMid.rotation.set(this.cloakPitch1, this.cloakYaw1 * 0.45, -this.cloakYaw1 * 0.42);
    j.cloakLower.rotation.set(this.cloakPitch2, this.cloakYaw2 * 0.35, -this.cloakYaw2 * 0.48);
  }

  /**
   * Dispose ONLY this rig instance's materials (never the shared cached GPU geometries).
   */
  public dispose(): void {
    untrackV2Materials(this.root);
    for (let i = 0; i < this.ownedMaterials.length; i++) {
      this.ownedMaterials[i].dispose();
    }
  }
}

/**
 * Construct a hierarchical articulated humanoid rig backed by the shared geometry cache,
 * two high-contrast V2.2 ASCII-readable materials, and a 3-segment trailing cloak chain.
 */
export function createArticulatedRig(
  configInput: Partial<RigStyleConfig> = PLAYER_TRAVELER_RIG_STYLE,
): ArticulatedRig {
  const style: RigStyleConfig = { ...PLAYER_TRAVELER_RIG_STYLE, ...configInput };
  const g = getSharedRigGeometries();
  const { clothMat, armorMat, lanternMat } = createRigMaterials(style);

  const ownedMaterials: THREE.Material[] = [clothMat, armorMat];
  if (lanternMat) ownedMaterials.push(lanternMat);

  const root = new THREE.Group();
  root.name = 'articulated_rig';
  root.scale.setScalar(style.heightScale);

  const addMesh = (
    parent: THREE.Object3D,
    geo: THREE.BufferGeometry,
    mat: THREE.Material,
    px = 0,
    py = 0,
    pz = 0,
    rx = 0,
    ry = 0,
    rz = 0,
    sx = 1,
    sy = 1,
    sz = 1,
    isEmissive = false,
  ): THREE.Mesh => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(px, py, pz);
    m.rotation.set(rx, ry, rz);
    m.scale.set(sx, sy, sz);
    m.castShadow = true;
    m.receiveShadow = true;
    m.userData.sharedGeometry = true;
    if (isEmissive) m.userData.isEmissive = true;
    parent.add(m);
    return m;
  };

  // --- Pelvis (y = 0.88) ---
  const pelvisBaseY = 0.88;
  const pelvis = new THREE.Group();
  pelvis.name = 'pelvis';
  pelvis.position.set(0, pelvisBaseY, 0);
  addMesh(pelvis, g.pelvis, clothMat, 0, 0, 0, 0, 0, 0, style.torsoWidth, 1, 1);
  addMesh(pelvis, g.belt, armorMat, 0, 0, 0, 0, 0, 0, style.torsoWidth, 1, 1);
  addMesh(pelvis, g.beltBuckle, armorMat);
  // Layered dark tunic skirts hanging below the belt.
  addMesh(pelvis, g.tunicSkirtFront, clothMat, 0, 0.06, 0.14, -0.08, 0, 0, style.torsoWidth, 1, 1);
  addMesh(pelvis, g.tunicSkirtBack, clothMat, 0, 0.06, -0.14, 0.10, 0, 0, style.torsoWidth, 1, 1);

  if (style.hasHipLantern && lanternMat) {
    const lantern = new THREE.Group();
    lantern.position.set(-0.22 * style.torsoWidth, -0.02, 0.12);
    addMesh(lantern, g.lanternCap, armorMat, 0, 0.058, 0);
    addMesh(lantern, g.lanternCap, armorMat, 0, -0.058, 0);
    addMesh(lantern, g.lanternCore, lanternMat, 0, 0, 0, 0, 0, 0, 1, 1, 1, true);
    pelvis.add(lantern);
  }
  root.add(pelvis);

  // --- Torso (child of pelvis) ---
  const torso = new THREE.Group();
  torso.name = 'torso';
  torso.position.set(0, 0.13, 0);
  addMesh(torso, g.torso, clothMat, 0, 0, 0, 0, 0, 0, style.torsoWidth, 1, 1);
  // Silver-steel chest trim + gorget collar so torso twist reads unmistakably at 2x ASCII.
  addMesh(torso, g.chestPlate, armorMat, 0, 0, 0, 0, 0, 0, style.torsoWidth * 0.94, 1, 1);
  addMesh(torso, g.gorgetCollar, armorMat, 0, 0, 0, 0, 0, 0, style.torsoWidth, 1, 1);
  pelvis.add(torso);

  // --- Neck & Head (child of torso) ---
  const neck = new THREE.Group();
  neck.name = 'neck';
  neck.position.set(0, 0.45, 0);
  addMesh(neck, g.neck, clothMat);
  torso.add(neck);

  const head = new THREE.Group();
  head.name = 'head';
  head.position.set(0, 0.06, 0);
  addMesh(head, g.headCore, clothMat);

  if (style.headStyle === 'hood_visor') {
    // Hooded dark cowl + pointed hood ridge + gleaming silver brow/visor rim.
    addMesh(head, g.hoodShell, clothMat, 0, 0, 0, 0, 0, 0, 1.04, 1.06, 1.08);
    addMesh(head, g.hoodPeak, clothMat, 0, 0, 0, -0.44, 0, 0);
    addMesh(head, g.visorBrow, armorMat);
  } else if (style.headStyle === 'helm') {
    addMesh(head, g.helmDome, armorMat);
    addMesh(head, g.visorBrow, armorMat, 0, -0.01, 0.01);
    addMesh(head, g.helmCrest, armorMat);
  } else if (style.headStyle === 'kasa') {
    addMesh(head, g.kasaCone, armorMat);
    addMesh(head, g.visorBrow, clothMat, 0, -0.02, 0.0);
  } else {
    addMesh(head, g.hoodShell, clothMat);
    addMesh(head, g.hoodPeak, clothMat, 0, 0, 0, -0.4, 0, 0);
  }
  neck.add(head);

  // --- Arms: leftShoulder -> leftElbow -> leftHandSocket, rightShoulder -> rightElbow -> rightHandSocket ---
  const buildArmChain = (
    side: -1 | 1,
    pauldronScale: number,
  ): {
    shoulder: THREE.Group;
    elbow: THREE.Group;
    handSocket: THREE.Group;
  } => {
    const shoulder = new THREE.Group();
    shoulder.name = side < 0 ? 'leftShoulder' : 'rightShoulder';
    shoulder.position.set(side * style.shoulderWidth, 0.39, 0.01);
    addMesh(shoulder, g.upperArm, clothMat);

    if (pauldronScale > 0.05) {
      addMesh(
        shoulder,
        g.pauldronDome,
        armorMat,
        side * 0.03,
        0.02,
        0.0,
        0,
        0,
        -side * 0.24,
        pauldronScale,
        pauldronScale * 0.88,
        pauldronScale,
      );
      addMesh(
        shoulder,
        g.pauldronRim,
        armorMat,
        side * 0.04,
        0.0,
        0.0,
        0,
        0,
        -side * 0.24,
        pauldronScale,
        pauldronScale,
        pauldronScale,
      );
    }

    const elbow = new THREE.Group();
    elbow.name = side < 0 ? 'leftElbow' : 'rightElbow';
    elbow.position.set(0, -0.265, 0);
    addMesh(elbow, g.forearm, clothMat);
    addMesh(elbow, g.vambraceTrim, armorMat);
    shoulder.add(elbow);

    const handSocket = new THREE.Group();
    handSocket.name = side < 0 ? 'leftHandSocket' : 'rightHandSocket';
    handSocket.position.set(0, -0.245, 0.015);
    addMesh(handSocket, g.hand, armorMat);
    elbow.add(handSocket);

    torso.add(shoulder);
    return { shoulder, elbow, handSocket };
  };

  const leftArm = buildArmChain(-1, style.leftPauldronScale);
  const rightArm = buildArmChain(1, style.rightPauldronScale);

  // Weapon mount child inside rightHandSocket (rotated PI on X to match Weapon.ts's -PI/2 blade convention).
  const weaponMount = new THREE.Group();
  weaponMount.name = 'weaponMount';
  weaponMount.position.set(0.01, -0.02, 0.04);
  weaponMount.rotation.x = Math.PI;
  rightArm.handSocket.add(weaponMount);

  // Pre-allocated blade base/tip trail anchors riding directly with weaponMount.
  const bladeBaseAnchor = new THREE.Object3D();
  bladeBaseAnchor.position.set(0, 0, -0.44); // Base of blade in weaponMount space (points +Z in world)
  weaponMount.add(bladeBaseAnchor);

  const bladeTipAnchor = new THREE.Object3D();
  bladeTipAnchor.position.set(0, 0, -1.66); // Tip of odachi in weaponMount space
  weaponMount.add(bladeTipAnchor);

  if (style.attachOdachi) {
    const odachi = createMoonlitOdachiModel(style.armorColor, style.clothColor);
    odachi.rotation.x = -Math.PI / 2;
    odachi.traverse((node) => {
      if (node instanceof THREE.Mesh) {
        const mats = Array.isArray(node.material) ? node.material : [node.material];
        for (const m of mats) ownedMaterials.push(m);
      }
    });
    weaponMount.add(odachi);
  }

  // --- Legs: leftHip -> leftKnee -> leftFoot, rightHip -> rightKnee -> rightFoot ---
  const buildLegChain = (
    side: -1 | 1,
  ): {
    hip: THREE.Group;
    knee: THREE.Group;
    foot: THREE.Group;
  } => {
    const hip = new THREE.Group();
    hip.name = side < 0 ? 'leftHip' : 'rightHip';
    hip.position.set(side * 0.13, -0.05, 0);
    addMesh(hip, g.thigh, clothMat);

    const knee = new THREE.Group();
    knee.name = side < 0 ? 'leftKnee' : 'rightKnee';
    knee.position.set(0, -0.39, 0);
    addMesh(knee, g.shin, clothMat);
    addMesh(knee, g.greavePlate, armorMat);
    hip.add(knee);

    const foot = new THREE.Group();
    foot.name = side < 0 ? 'leftFoot' : 'rightFoot';
    foot.position.set(0, -0.39, 0);
    addMesh(foot, g.foot, armorMat);
    knee.add(foot);

    pelvis.add(hip);
    return { hip, knee, foot };
  };

  const leftLeg = buildLegChain(-1);
  const rightLeg = buildLegChain(1);

  // --- 3-Segment Trailing Cloak Chain: torso -> cloakUpper -> cloakMid -> cloakLower ---
  const cloakUpper = new THREE.Group();
  cloakUpper.name = 'cloakUpper';
  cloakUpper.position.set(0, 0.41, -0.145);

  const cloakMid = new THREE.Group();
  cloakMid.name = 'cloakMid';
  cloakMid.position.set(0, -0.33 * Math.max(0.1, style.cloakLength), -0.008);

  const cloakLower = new THREE.Group();
  cloakLower.name = 'cloakLower';
  cloakLower.position.set(0, -0.35 * Math.max(0.1, style.cloakLength), -0.006);

  if (style.cloakLength > 0.05) {
    const cw = style.cloakWidth;
    const cl = style.cloakLength;
    addMesh(cloakUpper, g.cloakClasp, armorMat, 0, -0.01, 0.01);
    addMesh(cloakUpper, g.cloakUpper, clothMat, 0, 0, 0, 0, 0, 0, cw, cl, 1);
    addMesh(cloakMid, g.cloakMid, clothMat, 0, 0, 0, 0, 0, 0, cw, cl, 1);
    addMesh(cloakLower, g.cloakLower, clothMat, 0, 0, 0, 0, 0, 0, cw, cl, 1);
  }

  cloakUpper.add(cloakMid);
  cloakMid.add(cloakLower);
  torso.add(cloakUpper);

  const joints: ArticulatedRigJoints = {
    root,
    pelvis,
    torso,
    neck,
    head,
    leftShoulder: leftArm.shoulder,
    leftElbow: leftArm.elbow,
    leftHandSocket: leftArm.handSocket,
    rightShoulder: rightArm.shoulder,
    rightElbow: rightArm.elbow,
    rightHandSocket: rightArm.handSocket,
    weaponMount,
    bladeBaseAnchor,
    bladeTipAnchor,
    leftHip: leftLeg.hip,
    leftKnee: leftLeg.knee,
    leftFoot: leftLeg.foot,
    rightHip: rightLeg.hip,
    rightKnee: rightLeg.knee,
    rightFoot: rightLeg.foot,
    cloakUpper,
    cloakMid,
    cloakLower,
  };

  return new ArticulatedRig(joints, style, ownedMaterials, pelvisBaseY);
}
