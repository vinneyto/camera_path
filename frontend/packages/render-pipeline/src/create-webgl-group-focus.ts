import {
  Color,
  DepthTexture,
  Mesh,
  PlaneGeometry,
  ShaderMaterial,
  Vector2,
  WebGLRenderTarget,
  type Camera,
  type Scene,
  type WebGLRenderer,
} from "three";
import { RENDER_PIPELINE_PRE_SPLAT_TRANSPARENT_LAYER } from "./render-pipeline-scene-layers";
import {
  GROUP_FOCUS_FOG_COLOR,
  GROUP_FOCUS_FOG_STRENGTH,
  GROUP_FOCUS_OUTSIDE_LAYER,
} from "./group-focus-layer";

export function createWebGlGroupFocus(renderer: WebGLRenderer, scene: Scene) {
  const size = new Vector2();
  const mask = new WebGLRenderTarget(1, 1, {
    depthTexture: new DepthTexture(),
  });
  const inverseSize = new Vector2();
  const material = new ShaderMaterial({
    transparent: true,
    depthTest: true,
    depthWrite: false,
    toneMapped: false,
    uniforms: {
      maskColor: { value: mask.texture },
      maskDepth: { value: mask.depthTexture },
      inverseSize: { value: inverseSize },
      fogColor: { value: new Color(GROUP_FOCUS_FOG_COLOR) },
      fogStrength: { value: GROUP_FOCUS_FOG_STRENGTH },
    },
    vertexShader: `void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }`,
    fragmentShader: /* glsl */ `
      uniform sampler2D maskColor, maskDepth;
      uniform vec2 inverseSize;
      uniform vec3 fogColor;
      uniform float fogStrength;
      void main() {
        vec2 uv = gl_FragCoord.xy * inverseSize;
        float depth = texture2D(maskDepth, uv).r;
        float coverage = texture2D(maskColor, uv).a;
        if (coverage <= 0.0 || depth >= 1.0) discard;
        // Depth determines which surface owns a pixel, never how strongly it is fogged.
        gl_FragDepth = depth;
        gl_FragColor = vec4(fogColor, coverage * fogStrength);
        #include <colorspace_fragment>
      }
    `,
  });
  const quad = new Mesh(new PlaneGeometry(2, 2), material);
  quad.name = "Group focus fog";
  quad.layers.set(RENDER_PIPELINE_PRE_SPLAT_TRANSPARENT_LAYER);
  quad.frustumCulled = false;
  quad.raycast = () => undefined;
  // Before selection, Spark and the editing widgets.
  quad.renderOrder = -1.6;
  scene.add(quad);
  const clearColor = new Color();
  return {
    draw(camera: Camera) {
      renderer.getDrawingBufferSize(size);
      if (size.x <= 0 || size.y <= 0) return;
      mask.setSize(size.x, size.y);
      inverseSize.set(1 / size.x, 1 / size.y);
      const previousLayers = camera.layers.mask;
      const previousTarget = renderer.getRenderTarget();
      const face = renderer.getActiveCubeFace();
      const mip = renderer.getActiveMipmapLevel();
      const background = scene.background;
      const autoClear = renderer.autoClear;
      renderer.getClearColor(clearColor);
      const clearAlpha = renderer.getClearAlpha();
      const { autoUpdate, needsUpdate } = renderer.shadowMap;
      try {
        camera.layers.set(GROUP_FOCUS_OUTSIDE_LAYER);
        scene.background = null;
        renderer.autoClear = false;
        renderer.shadowMap.autoUpdate = renderer.shadowMap.needsUpdate = false;
        renderer.setRenderTarget(mask);
        renderer.setClearColor(0, 0);
        renderer.clear(true, true, false);
        renderer.render(scene, camera);
      } finally {
        camera.layers.mask = previousLayers;
        scene.background = background;
        renderer.autoClear = autoClear;
        renderer.shadowMap.autoUpdate = autoUpdate;
        renderer.shadowMap.needsUpdate = needsUpdate;
        renderer.setClearColor(clearColor, clearAlpha);
        renderer.setRenderTarget(previousTarget, face, mip);
      }
    },
    dispose() {
      quad.removeFromParent();
      quad.geometry.dispose();
      material.dispose();
      mask.dispose();
    },
  };
}
