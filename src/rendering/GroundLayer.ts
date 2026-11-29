import * as THREE from 'three';
import type { TerrainGrid } from '../core/TerrainGrid';
import { SDF_RANGE } from '../core/TerrainGrid';
import type { FrameContext, IRenderLayer } from '../core/types';
import { V2_RENDER_DEFAULTS, type V2RenderConfig } from './V2RenderConfig';

interface GroundUniforms {
  uTerrainMap: { value: THREE.DataTexture };
  uWorldSize: { value: number };
  uSdfRange: { value: number };
  uBaseTint: { value: THREE.Color };
  uGroundColor: { value: THREE.Color };
  uGroundDetail: { value: number };
  uKeyLightDir: { value: THREE.Vector3 };
  uOverallLightColor: { value: THREE.Color };
  uAmbientTintColor: { value: THREE.Color };
  uPlayerPos: { value: THREE.Vector3 };
  uPlayerAuraRadius: { value: number };
  uPlayerAuraIntensity: { value: number };
  uLocalShadowLift: { value: number };
}

export class GroundLayer implements IRenderLayer {
  public readonly object3D: THREE.Mesh;
  private readonly material: THREE.MeshPhongMaterial;
  private readonly uniforms: GroundUniforms;

  constructor(terrain: TerrainGrid, areaSize?: number, config: Readonly<V2RenderConfig> = V2_RENDER_DEFAULTS) {
    const keyRad = (config.keyLightAngle * Math.PI) / 180;
    const keyDir = new THREE.Vector3(
      Math.sin(keyRad) * 17.5,
      14.5,
      Math.cos(keyRad) * 17.5,
    ).normalize();

    this.uniforms = {
      uTerrainMap: { value: terrain.texture },
      uWorldSize: { value: terrain.worldSize },
      uSdfRange: { value: SDF_RANGE },
      uBaseTint: { value: new THREE.Color(1, 1, 1) },
      uGroundColor: { value: new THREE.Color(config.groundColor) },
      uGroundDetail: { value: config.groundDetail },
      uKeyLightDir: { value: keyDir },
      uOverallLightColor: { value: new THREE.Color(config.overallLightColor) },
      uAmbientTintColor: { value: new THREE.Color(config.ambientTintColor) },
      uPlayerPos: { value: new THREE.Vector3(0, 0, 0) },
      uPlayerAuraRadius: { value: config.playerAuraRadius },
      uPlayerAuraIntensity: { value: config.playerAuraIntensity },
      uLocalShadowLift: { value: config.localShadowLift },
    };

    this.material = new THREE.MeshPhongMaterial({
      color: new THREE.Color(0xffffff),
      specular: new THREE.Color(0x000000),
      shininess: 0,
      depthWrite: true,
    });

    this.material.customProgramCacheKey = () => 'v22-ground-smooth-floor';
    this.material.onBeforeCompile = (shader) => {
      shader.uniforms.uTerrainMap = this.uniforms.uTerrainMap;
      shader.uniforms.uWorldSize = this.uniforms.uWorldSize;
      shader.uniforms.uSdfRange = this.uniforms.uSdfRange;
      shader.uniforms.uBaseTint = this.uniforms.uBaseTint;
      shader.uniforms.uGroundColor = this.uniforms.uGroundColor;
      shader.uniforms.uGroundDetail = this.uniforms.uGroundDetail;
      shader.uniforms.uKeyLightDir = this.uniforms.uKeyLightDir;
      shader.uniforms.uOverallLightColor = this.uniforms.uOverallLightColor;
      shader.uniforms.uAmbientTintColor = this.uniforms.uAmbientTintColor;
      shader.uniforms.uPlayerPos = this.uniforms.uPlayerPos;
      shader.uniforms.uPlayerAuraRadius = this.uniforms.uPlayerAuraRadius;
      shader.uniforms.uPlayerAuraIntensity = this.uniforms.uPlayerAuraIntensity;
      shader.uniforms.uLocalShadowLift = this.uniforms.uLocalShadowLift;

      shader.vertexShader = shader.vertexShader.replace(
        '#include <common>',
        `#include <common>
        varying vec3 vGPos;`,
      );
      shader.vertexShader = shader.vertexShader.replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vGPos = (modelMatrix * vec4(transformed, 1.0)).xyz;`,
      );

      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <common>',
        `#include <common>
        varying vec3 vGPos;
        uniform sampler2D uTerrainMap;
        uniform float uWorldSize;
        uniform float uSdfRange;
        uniform vec3 uBaseTint;
        uniform vec3 uGroundColor;
        uniform float uGroundDetail;
        uniform vec3 uKeyLightDir;
        uniform vec3 uOverallLightColor;
        uniform vec3 uAmbientTintColor;
        uniform vec3 uPlayerPos;
        uniform float uPlayerAuraRadius;
        uniform float uPlayerAuraIntensity;
        uniform float uLocalShadowLift;`,
      );

      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        vec2 gameplayPos = vec2(vGPos.x, -vGPos.z);
        vec2 terrainUv = (gameplayPos + uWorldSize * 0.5) / uWorldSize;
        vec4 terrainSample = texture2D(uTerrainMap, terrainUv);

        // Leave the river channel open so the water plane shows through.
        float riverByte = terrainSample.r * 255.0;
        if (riverByte < 128.0) discard;

        float edgeDist = (riverByte - 128.0) / 128.0 * uSdfRange;
        float pathVal = terrainSample.b;
        float blightVal = terrainSample.g;

        float trailMask = smoothstep(0.38, 0.92, pathVal);
        float bankEdge = 1.0 - smoothstep(0.0, 1.35, edgeDist);

        // Smooth noise-free dark floor: Level 1 near-black (#020504) for high-contrast grass & flowers,
        // Level 2 smooth warm dark earth (untouched), preserving footpath and shoreline blending.
        float warmScene = smoothstep(0.05, 0.35, uAmbientTintColor.r - uAmbientTintColor.b);
        vec3 baseEarth = mix(vec3(0.0026, 0.0065, 0.0052), vec3(0.068, 0.064, 0.056), warmScene);
        vec3 trailEarth = mix(vec3(0.010, 0.018, 0.015), vec3(0.115, 0.105, 0.085), warmScene);
        vec3 bankEarth = mix(vec3(0.006, 0.013, 0.012), vec3(0.082, 0.076, 0.068), warmScene);

        vec3 surf = mix(baseEarth, trailEarth, trailMask * 0.78);
        surf = mix(surf, bankEarth, bankEdge * 0.72);

        // Cold blight corruption tint along northern riverbed & nodes.
        surf = mix(surf, vec3(0.010, 0.032, 0.020), blightVal * 0.38);

        diffuseColor.rgb = surf * uBaseTint;`,
      );

      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <opaque_fragment>',
        `// Subtle non-shadowing player aura lifts shadowed floor gently around player boots.
        float distP = length(vGPos.xz - uPlayerPos.xz);
        float pLift = 1.0 - smoothstep(0.45, max(1.4, uPlayerAuraRadius), distP);
        pLift *= pLift;
        float warmLift = smoothstep(0.05, 0.35, uAmbientTintColor.r - uAmbientTintColor.b);
        vec3 liftTint = mix(vec3(1.0), uOverallLightColor, 0.55);
        outgoingLight += diffuseColor.rgb * liftTint * (mix(0.18, 0.42, warmLift) + pLift * (0.75 * uLocalShadowLift + 0.32 * uPlayerAuraIntensity));
        #include <opaque_fragment>`,
      );
    };

    const geometry = new THREE.PlaneGeometry(areaSize ?? terrain.worldSize, areaSize ?? terrain.worldSize);
    this.object3D = new THREE.Mesh(geometry, this.material);
    this.object3D.rotation.x = -Math.PI / 2;
    this.object3D.position.y = 0;
    this.object3D.receiveShadow = true;
  }

  public update(ctx: FrameContext): void {
    this.uniforms.uPlayerPos.value.set(ctx.playerPos.x, 0, -ctx.playerPos.y);
  }

  /** Warm dry-earth multiplier tint for the arena (white = no change). */
  public setBaseTint(color: THREE.Color): void {
    this.uniforms.uBaseTint.value.copy(color);
  }

  /** Palette Ground channel: drives the micro-ASCII soil base colour. */
  public setGroundColor(color: THREE.Color): void {
    this.uniforms.uGroundColor.value.copy(color);
  }

  /** Live-update overall directional & ambient light tints from the active theme/palette. */
  public setLightingColors(overall: THREE.Color, ambient: THREE.Color): void {
    this.uniforms.uOverallLightColor.value.copy(overall);
    this.uniforms.uAmbientTintColor.value.copy(ambient);
  }

  /** Update the key light direction used by finite-difference normal relief. */
  public setKeyLightDir(dir: THREE.Vector3): void {
    this.uniforms.uKeyLightDir.value.copy(dir).normalize();
  }

  public setConfig(config: Readonly<V2RenderConfig>): void {
    this.uniforms.uGroundDetail.value = config.groundDetail;
    this.uniforms.uPlayerAuraRadius.value = config.playerAuraRadius;
    this.uniforms.uPlayerAuraIntensity.value = config.playerAuraIntensity;
    this.uniforms.uLocalShadowLift.value = config.localShadowLift;
  }

  public dispose(): void {
    this.object3D.geometry.dispose();
    this.material.dispose();
  }
}
