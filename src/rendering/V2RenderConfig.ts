export type FogMode = 'micro-ascii' | 'fine-ascii' | 'smooth';
export type GridLockMode = 'entity-world' | 'screen';
export type WaterMode = 'true-ascii' | 'hybrid';

export interface V2RenderConfig {
  worldCellSize: number;
  charDensity: number;
  groundDensity: number;
  groundDetail: number;
  grassFineness: number;
  grassPacking: number;
  fogMode: FogMode;
  fogMicroScale: number;
  gridLockMode: GridLockMode;
  glyphSmoothing: number;
  contrastBlackPoint: number;
  blackBloomStrength: number;
  blackBloomRadius: number;
  whiteBloomStrength: number;
  whiteBloomThreshold: number;
  keyLightAngle: number;
  keyLightIntensity: number;
  playerAuraRadius: number;
  playerAuraIntensity: number;
  localShadowLift: number;
  normalBumpStrength: number;
  outerEdgeDarkening: number;
  silverTreeContour: number;
  windSpeed: number;
  fogOpacity: number;
  waterFlowSpeed: number;
  wakeStrength: number;
  waterMode: WaterMode;
  waterDensity: number;
  groundColor: string;
  grassBaseColor: string;
  grassTipColor: string;
  flowerColor: string;
  flowerAccentColor: string;
  overallLightColor: string;
  ambientTintColor: string;
}

/** Locked Engine V2.2 "Moonlit Ruins" default rendering configuration. */
export const V2_RENDER_DEFAULTS: Readonly<V2RenderConfig> = {
  worldCellSize: 4,
  charDensity: 2,
  groundDensity: 1.5,
  groundDetail: 1.5,
  grassFineness: 1.55,
  grassPacking: 2.8,
  fogMode: 'micro-ascii',
  fogMicroScale: 2,
  gridLockMode: 'entity-world',
  glyphSmoothing: 0.55,
  contrastBlackPoint: 0.055,
  blackBloomStrength: 0.65,
  blackBloomRadius: 1.35,
  whiteBloomStrength: 0.96,
  whiteBloomThreshold: 0.22,
  keyLightAngle: 156,
  keyLightIntensity: 3.8,
  playerAuraRadius: 2,
  playerAuraIntensity: 2.05,
  localShadowLift: 0.14,
  normalBumpStrength: 1.15,
  outerEdgeDarkening: 0.95,
  silverTreeContour: 0.62,
  windSpeed: 0.65,
  fogOpacity: 0.7,
  waterFlowSpeed: 0.1,
  wakeStrength: 0.45,
  waterMode: 'true-ascii',
  waterDensity: 0.5,
  groundColor: '#020504',
  grassBaseColor: '#3f8c54',
  grassTipColor: '#0f2918',
  flowerColor: '#e8f4ff',
  flowerAccentColor: '#9fb4c8',
  overallLightColor: '#e4eefc',
  ambientTintColor: '#6d88a8',
};

export function createV2RenderConfig(overrides?: Partial<V2RenderConfig>): V2RenderConfig {
  return { ...V2_RENDER_DEFAULTS, ...overrides };
}

/** Locked V2.2 lookdev defaults for the active level (Moonlit Ruins vs Sunset Wheatfield). */
export function getLevelV2Defaults(levelId: string): V2RenderConfig {
  if (levelId === 'act2_wheatfield') {
    return {
      ...V2_RENDER_DEFAULTS,
      contrastBlackPoint: 0.09,
      blackBloomStrength: 0.86,
      outerEdgeDarkening: 0.95,
      keyLightAngle: 235,
      keyLightIntensity: 3.6,
      whiteBloomStrength: 1.35,
      whiteBloomThreshold: 0.42,
      fogOpacity: 0.52,
      silverTreeContour: 1.05,
      groundColor: '#ff5385',
      grassBaseColor: '#c4a260',
      grassTipColor: '#eff27f',
      overallLightColor: '#ffad52',
      ambientTintColor: '#d46a4c',
    };
  }
  return { ...V2_RENDER_DEFAULTS };
}
