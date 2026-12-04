import * as THREE from 'three';
import type { FrameContext, IRenderLayer } from '../core/types';
import type { WeatherMode } from '../core/LevelTheme';
import type { GlyphAtlas } from './GlyphAtlas';
import { V2_RENDER_DEFAULTS, type V2RenderConfig } from './V2RenderConfig';

const WEATHER_VERTEX_SHADER = /* glsl */ `
  attribute vec3 aOffset;
  attribute float aSpeed;
  attribute float aGlyphIndex;
  attribute vec3 aColor;
  attribute float aType; // 0.0 = rain, 1.0 = firefly/spore, 2.0 = falling petal

  uniform float uTime;
  uniform vec2 uPlayerPos;
  uniform vec2 uBounds;

  varying vec2 vUv;
  varying float vGlyphIndex;
  varying vec3 vColor;
  varying float vAlpha;

  void main() {
    vUv = uv;
    vGlyphIndex = aGlyphIndex;
    vColor = aColor;

    vec2 pos = aOffset.xy;

    if (aType < 0.5) {
      // Diagonal falling rain.
      pos.x -= uTime * aSpeed * 0.35;
      pos.y -= uTime * aSpeed;
      vAlpha = 0.55;
    } else if (aType < 1.5) {
      // Slow drifting fireflies / spores.
      pos.x += sin(uTime * 0.8 + aOffset.z * 6.28) * 1.4;
      pos.y += cos(uTime * 0.6 + aOffset.z * 6.28) * 1.1;
      vAlpha = 0.35 + 0.65 * (0.5 + 0.5 * sin(uTime * 3.0 + aOffset.z * 12.0));
    } else {
      // Wilted petals: flutter down with a side-to-side sway.
      pos.y -= uTime * aSpeed * 0.22;
      pos.x += sin(uTime * 1.2 + aOffset.z * 6.28) * 1.8;
      vAlpha = 0.85;
    }

    // Wrap particles seamlessly around the player so weather is infinite, then
    // map the 2D gameplay position into the tilted 3D world (x, height, -gy).
    vec2 rel = mod(pos - uPlayerPos + uBounds * 0.5, uBounds) - uBounds * 0.5;
    vec3 worldCenter = vec3(uPlayerPos.x + rel.x, 2.5, -(uPlayerPos.y + rel.y));

    vec4 worldPosition = vec4(worldCenter + vec3(position.x, position.y, 0.0), 1.0);
    gl_Position = projectionMatrix * viewMatrix * worldPosition;
  }
`;

const WEATHER_FRAGMENT_SHADER = /* glsl */ `
  uniform sampler2D uAtlas;
  uniform vec2 uAtlasGrid;

  varying vec2 vUv;
  varying float vGlyphIndex;
  varying vec3 vColor;
  varying float vAlpha;

  void main() {
    float idx = floor(vGlyphIndex + 0.5);
    float col = mod(idx, uAtlasGrid.x);
    float row = floor(idx / uAtlasGrid.x);

    vec2 atlasUv = vec2(
      (col + vUv.x) / uAtlasGrid.x,
      1.0 - ((row + 1.0 - vUv.y) / uAtlasGrid.y)
    );

    float glyphAlpha = texture2D(uAtlas, atlasUv).a;
    if (glyphAlpha < 0.15) discard;

    gl_FragColor = vec4(vColor, glyphAlpha * vAlpha);
  }
`;

const FOG_VERTEX_SHADER = /* glsl */ `
  varying vec3 vWPos;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWPos = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const FOG_FRAGMENT_SHADER = /* glsl */ `
  precision highp float;
  varying vec3 vWPos;

  uniform float uTime;
  uniform float uWindSpeed;
  uniform float uFogOpacity;
  uniform vec3 uPlayerPos;
  uniform vec3 uOverallLightColor;
  uniform vec3 uAmbientTintColor;

  float fHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float fNoise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(fHash(i), fHash(i + vec2(1.0, 0.0)), f.x),
      mix(fHash(i + vec2(0.0, 1.0)), fHash(i + vec2(1.0, 1.0)), f.x),
      f.y
    );
  }
  float fFbm(vec2 p) {
    float v = 0.0, a = 0.54;
    for (int i = 0; i < 3; i++) {
      v += a * fNoise(p);
      p *= 2.03;
      a *= 0.5;
    }
    return v;
  }

  void main() {
    if (uFogOpacity <= 0.005) discard;
    float t = uTime * 0.16 * max(0.20, uWindSpeed);

    // Smooth low-frequency world-space domain-warped FBM mist (composited unquantized).
    vec2 p1 = vWPos.xz * 0.11 + vec2(t, -t * 0.42);
    vec2 warp = vec2(fFbm(p1 + vec2(3.1, 1.7)), fFbm(p1 + vec2(-2.4, 4.3)));
    float ribbon = fFbm(vWPos.xz * 0.14 + warp * 1.25 - vec2(t * 0.95, t * 0.28));

    float distFromPlayer = length(vWPos.xz - uPlayerPos.xz);
    float edgeFade = 1.0 - smoothstep(18.0, 27.0, distFromPlayer);
    float playerPart = smoothstep(0.65, 2.6, distFromPlayer);

    float density = smoothstep(0.36, 0.80, ribbon) * edgeFade * (0.36 + 0.64 * playerPart);
    float alpha = clamp(density * uFogOpacity * 0.24, 0.0, 0.34);
    if (alpha < 0.003) discard;

    vec3 lowFog = mix(vec3(0.30, 0.38, 0.46), uAmbientTintColor * 1.15 + vec3(0.10), 0.50);
    vec3 hiFog  = mix(vec3(0.56, 0.66, 0.74), uOverallLightColor * 0.82, 0.55);
    vec3 fogCol = mix(lowFog, hiFog, density);
    gl_FragColor = vec4(fogCol, alpha);
  }
`;

export class WeatherLayer implements IRenderLayer {
  public readonly object3D: THREE.InstancedMesh;
  /** Ground-hugging smooth FBM mist planes rendered into `atmoRT` (unquantized). */
  public readonly fogObject3D = new THREE.Group();
  private readonly material: THREE.ShaderMaterial;
  private readonly fogMaterial: THREE.ShaderMaterial;
  private readonly fogGeometry: THREE.PlaneGeometry;

  constructor(
    atlas: GlyphAtlas,
    mode: WeatherMode = 'rain',
    rainCount = 760,
    sporeCount = 170,
    petalCount = 85,
    config: Readonly<V2RenderConfig> = V2_RENDER_DEFAULTS,
  ) {
    const total = rainCount + sporeCount + petalCount;
    const boundsX = 48;
    const boundsY = 48;
    const petals = mode === 'petals';

    const geometry = new THREE.PlaneGeometry(0.42, 0.72);
    const offsets = new Float32Array(total * 3);
    const speeds = new Float32Array(total);
    const glyphIndices = new Float32Array(total);
    const colors = new Float32Array(total * 3);
    const types = new Float32Array(total);

    const rainIdx = atlas.getIndex(':');
    const sporeIdx = atlas.getIndex('.');
    const petalIdx = atlas.getIndex('*');

    for (let i = 0; i < total; i++) {
      offsets[i * 3 + 0] = (Math.random() - 0.5) * boundsX;
      offsets[i * 3 + 1] = (Math.random() - 0.5) * boundsY;
      offsets[i * 3 + 2] = Math.random();

      if (i < rainCount) {
        types[i] = 0.0;
        speeds[i] = petals ? 2.0 + Math.random() * 3.0 : 14.0 + Math.random() * 8.0;
        glyphIndices[i] = rainIdx;
        colors[i * 3 + 0] = petals ? 0.95 : 0.55;
        colors[i * 3 + 1] = petals ? 0.72 : 0.68;
        colors[i * 3 + 2] = petals ? 0.42 : 0.82;
      } else if (i < rainCount + sporeCount) {
        types[i] = 1.0;
        speeds[i] = 1.0;
        glyphIndices[i] = sporeIdx;
        colors[i * 3 + 0] = petals ? 0.88 : 0.5;
        colors[i * 3 + 1] = petals ? 0.44 : 0.6;
        colors[i * 3 + 2] = petals ? 0.2 : 0.3;
      } else {
        types[i] = 2.0;
        speeds[i] = 0.6 + Math.random() * 0.8;
        glyphIndices[i] = petalIdx;
        colors[i * 3 + 0] = petals ? 0.78 : 0.5;
        colors[i * 3 + 1] = petals ? 0.26 : 0.28;
        colors[i * 3 + 2] = petals ? 0.2 : 0.26;
      }
    }

    geometry.setAttribute('aOffset', new THREE.InstancedBufferAttribute(offsets, 3));
    geometry.setAttribute('aSpeed', new THREE.InstancedBufferAttribute(speeds, 1));
    geometry.setAttribute('aGlyphIndex', new THREE.InstancedBufferAttribute(glyphIndices, 1));
    geometry.setAttribute('aColor', new THREE.InstancedBufferAttribute(colors, 3));
    geometry.setAttribute('aType', new THREE.InstancedBufferAttribute(types, 1));

    this.material = new THREE.ShaderMaterial({
      vertexShader: WEATHER_VERTEX_SHADER,
      fragmentShader: WEATHER_FRAGMENT_SHADER,
      uniforms: {
        uAtlas: { value: atlas.texture },
        uAtlasGrid: { value: new THREE.Vector2(atlas.cols, atlas.rows) },
        uTime: { value: 0 },
        uPlayerPos: { value: new THREE.Vector2(0, 0) },
        uBounds: { value: new THREE.Vector2(boundsX, boundsY) },
      },
      transparent: true,
      depthWrite: false,
    });

    this.object3D = new THREE.InstancedMesh(geometry, this.material, total);
    this.object3D.frustumCulled = false;

    // Ground-hugging 2-tier drifting FBM fog planes (fed into atmoRT for Row 4 micro-ASCII).
    this.fogMaterial = new THREE.ShaderMaterial({
      vertexShader: FOG_VERTEX_SHADER,
      fragmentShader: FOG_FRAGMENT_SHADER,
      uniforms: {
        uTime: { value: 0 },
        uWindSpeed: { value: config.windSpeed },
        uFogOpacity: { value: config.fogOpacity },
        uPlayerPos: { value: new THREE.Vector3(0, 0, 0) },
        uOverallLightColor: { value: new THREE.Color(config.overallLightColor) },
        uAmbientTintColor: { value: new THREE.Color(config.ambientTintColor) },
      },
      transparent: true,
      depthTest: true,
      depthWrite: false,
    });

    this.fogGeometry = new THREE.PlaneGeometry(56, 56);
    const fogLow = new THREE.Mesh(this.fogGeometry, this.fogMaterial);
    fogLow.rotation.x = -Math.PI / 2;
    fogLow.position.y = 0.52;
    fogLow.frustumCulled = false;
    this.fogObject3D.add(fogLow);

    const fogMid = new THREE.Mesh(this.fogGeometry, this.fogMaterial);
    fogMid.rotation.x = -Math.PI / 2;
    fogMid.position.y = 1.18;
    fogMid.frustumCulled = false;
    this.fogObject3D.add(fogMid);
  }

  public setLightingColors(overall: THREE.Color, ambient: THREE.Color): void {
    (this.fogMaterial.uniforms.uOverallLightColor.value as THREE.Color).copy(overall);
    (this.fogMaterial.uniforms.uAmbientTintColor.value as THREE.Color).copy(ambient);
  }

  public setConfig(config: Readonly<V2RenderConfig>): void {
    this.fogMaterial.uniforms.uWindSpeed.value = config.windSpeed;
    this.fogMaterial.uniforms.uFogOpacity.value = config.fogOpacity;
  }

  public update(ctx: FrameContext): void {
    this.material.uniforms.uTime.value = ctx.elapsed;
    (this.material.uniforms.uPlayerPos.value as THREE.Vector2).set(ctx.playerPos.x, ctx.playerPos.y);

    this.fogMaterial.uniforms.uTime.value = ctx.elapsed;
    (this.fogMaterial.uniforms.uPlayerPos.value as THREE.Vector3).set(
      ctx.playerPos.x,
      0,
      -ctx.playerPos.y,
    );
    // Keep the 56x56 fog planes centered under the player while FBM stays world-anchored.
    this.fogObject3D.position.set(ctx.playerPos.x, 0, -ctx.playerPos.y);
  }

  public dispose(): void {
    this.object3D.geometry.dispose();
    this.material.dispose();
    this.fogGeometry.dispose();
    this.fogMaterial.dispose();
  }
}
