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
      specular: new THREE.Color(0x102218),
      shininess: 14,
      depthWrite: true,
    });

    this.material.customProgramCacheKey = () => 'v22-ground-detail-terrain';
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
        uniform float uLocalShadowLift;

        float gh(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        float gn(vec2 p) {
          vec2 i = floor(p), f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          return mix(
            mix(gh(i), gh(i + vec2(1.0, 0.0)), f.x),
            mix(gh(i + vec2(0.0, 1.0)), gh(i + vec2(1.0, 1.0)), f.x),
            f.y
          );
        }
        float gHeight(vec2 xz) {
          return gn(xz * 0.55) * 0.45
               + gn(xz * 1.95) * 0.30
               + gn(xz * 5.60) * 0.17
               + gn(xz * 13.5) * 0.08;
        }`,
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

        float det = max(0.0, uGroundDetail);

        // Finite-difference multi-octave soil, pebble & moss normal relief.
        float hC = gHeight(vGPos.xz);
        float hX = gHeight(vGPos.xz + vec2(0.09, 0.0));
        float hZ = gHeight(vGPos.xz + vec2(0.0, 0.09));
        vec3 gNormal = normalize(vec3((hC - hX) * (2.6 * det), 1.0, (hC - hZ) * (2.6 * det)));

        float nMoss = smoothstep(0.42, 0.76, gn(vGPos.xz * 0.65 + vec2(4.2, -1.7)));
        float nPebble = smoothstep(0.58, 0.86, gn(vGPos.xz * 6.8)) * min(1.0, det * 0.85);
        float nGrain = gn(vGPos.xz * 15.0);

        float trailMask = smoothstep(0.38, 0.92, pathVal);
        float bankEdge = 1.0 - smoothstep(0.0, 1.35, edgeDist);

        // Preserve exact V2.2 dark earth tones (e.g. Level 1 #0b130f) while keeping bright
        // palette channels (e.g. Level 2 sunset rose) rich and non-clipping under Phong lighting.
        const vec3 GND_LUMA = vec3(0.299, 0.587, 0.114);
        float rawGndLum = dot(uGroundColor, GND_LUMA);
        vec3 effGround = uGroundColor * min(1.0, 0.045 / max(rawGndLum, 1e-4));

        // Base earth + moss patches + damp footpath + rocky river shoreline + blight corruption.
        vec3 baseEarth = effGround * (1.25 + (hC * 1.35 + nGrain * 0.55) * det);
        vec3 mossTint  = mix(effGround * 1.85, vec3(0.045, 0.145, 0.075), 0.45);
        vec3 trailEarth = mix(effGround * 1.9, uOverallLightColor * 0.14 + uAmbientTintColor * 0.16, 0.55)
                        * (0.72 + 0.65 * hC * min(1.6, 0.5 + det));
        vec3 bankRock  = mix(effGround, uAmbientTintColor * 0.24 + uOverallLightColor * 0.10, 0.62)
                       * (0.65 + 0.85 * nPebble + 0.35 * hC);

        vec3 surf = mix(baseEarth, mossTint, nMoss * min(1.0, det * 0.65) * 0.65);
        surf = mix(surf, trailEarth, trailMask * 0.78);
        surf = mix(surf, bankRock, bankEdge * 0.72);
        surf += (uOverallLightColor * 0.065) * nPebble * (0.35 + 0.65 * trailMask + 0.75 * bankEdge);

        // Cold blight corruption tint along northern riverbed & nodes.
        surf = mix(surf, vec3(0.035, 0.085, 0.055), blightVal * 0.38);

        // Procedural normal-map relief responding to directional key light.
        float bumpNdotL = clamp(dot(gNormal, normalize(uKeyLightDir)), 0.15, 1.35);
        float reliefShade = mix(1.0, 0.48 + 0.92 * bumpNdotL, clamp(det * 0.62, 0.0, 1.0));
        diffuseColor.rgb = surf * reliefShade * uBaseTint;`,
      );

      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <opaque_fragment>',
        `// Non-shadowing player aura lifts shadowed micro-ASCII ground pockets cleanly.
        float distP = length(vGPos.xz - uPlayerPos.xz);
        float pLift = 1.0 - smoothstep(0.45, max(1.4, uPlayerAuraRadius), distP);
        pLift *= pLift;
        vec3 liftTint = mix(vec3(1.0), uOverallLightColor, 0.55);
        outgoingLight += diffuseColor.rgb * liftTint * (0.42 + pLift * (1.35 * uLocalShadowLift + 0.68 * uPlayerAuraIntensity));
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
