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
  SELECTION_OUTLINE_MASK_LAYER,
  SELECTION_OUTLINE_TAP_GROUPS,
  SELECTION_OUTLINE_OCCLUDER_LAYER,
  SELECTION_OUTLINE_CSS_RADIUS,
  SELECTION_OUTLINE_AA_FRINGE,
} from "./selection-outline-constants";

export function createWebGlSelectionOutline(
  renderer: WebGLRenderer,
  scene: Scene,
) {
  const size = new Vector2();
  const mask = new WebGLRenderTarget(1, 1, {
    depthTexture: new DepthTexture(),
  });
  const sceneDepth = new WebGLRenderTarget(1, 1, {
    depthTexture: new DepthTexture(),
  });
  const invSize = new Vector2();
  const dpr = { value: 1 };
  const tap = ([x, y]: readonly [number, number]) => /* glsl */ `{
    float depth = visibleSelectionDepth(uv + vec2(${x.toFixed(1)}, ${y.toFixed(1)}) * invSize);
    if (depth < 1.0 && depth <= targetDepth) {
      closest = min(closest, depth);
      coverage = max(coverage, weight);
    }
  }`;
  const outlineColor = new Color();
  const material = new ShaderMaterial({
    transparent: true,
    depthTest: true,
    depthWrite: false,
    toneMapped: false,
    uniforms: {
      maskDepth: { value: mask.depthTexture },
      sceneDepth: { value: sceneDepth.depthTexture },
      invSize: { value: invSize },
      dpr,
      outlineColor: { value: outlineColor },
    },
    vertexShader: `void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }`,
    fragmentShader: /* glsl */ `
      uniform sampler2D maskDepth, sceneDepth;
      uniform vec2 invSize;
      uniform float dpr;
      uniform vec3 outlineColor;
      float visibleSelectionDepth(vec2 uv) {
        float selected = texture2D(maskDepth, uv).r;
        // Compare identical depth formats without a tolerance: near the far
        // plane a small device-depth bias can reveal visibly occluded shapes.
        return selected <= texture2D(sceneDepth, uv).r ? selected : 1.0;
      }
      void main() {
        vec2 uv = gl_FragCoord.xy * invSize;
        if (visibleSelectionDepth(uv) < 1.0) discard;
        float closest = 1.0;
        float coverage = 0.0;
        float targetDepth = texture2D(sceneDepth, uv).r;
        float radius = dpr * ${SELECTION_OUTLINE_CSS_RADIUS.toFixed(1)};
        ${SELECTION_OUTLINE_TAP_GROUPS.map(
          ([distance, taps]) => /* glsl */ `{
            float weight = clamp(radius + ${SELECTION_OUTLINE_AA_FRINGE.toFixed(1)} - ${distance.toFixed(8)}, 0.0, 1.0);
            if (weight > 0.0) { ${taps.map(tap).join("\n")} }
          }`,
        ).join("\n")}
        if (coverage <= 0.0) discard;
        // Test the expanded edge against opaque depth in the normal scene.
        gl_FragDepth = closest;
        gl_FragColor = vec4(outlineColor, coverage);
        #include <colorspace_fragment>
      }
    `,
  });
  const quad = new Mesh(new PlaneGeometry(2, 2), material);
  quad.name = "Selection outline";
  quad.layers.set(RENDER_PIPELINE_PRE_SPLAT_TRANSPARENT_LAYER);
  quad.frustumCulled = false;
  quad.raycast = () => undefined;
  // After the grid, before Spark (-1) and the editing widgets.
  quad.renderOrder = -1.5;
  scene.add(quad);

  return {
    setColor(color: string) {
      outlineColor.set(color);
    },
    drawMask(camera: Camera) {
      renderer.getDrawingBufferSize(size);
      if (size.x <= 0 || size.y <= 0) return;
      mask.setSize(size.x, size.y);
      sceneDepth.setSize(size.x, size.y);
      invSize.set(1 / size.x, 1 / size.y);
      dpr.value = renderer.getPixelRatio();

      const previousLayers = camera.layers.mask;
      const previousTarget = renderer.getRenderTarget();
      const previousFace = renderer.getActiveCubeFace();
      const previousMip = renderer.getActiveMipmapLevel();
      const previousBackground = scene.background;
      const previousAutoClear = renderer.autoClear;
      const { autoUpdate, needsUpdate } = renderer.shadowMap;
      try {
        scene.background = null;
        renderer.autoClear = false;
        renderer.shadowMap.autoUpdate = renderer.shadowMap.needsUpdate = false;
        // Reject occluded source pixels before growing the silhouette. Neither
        // private layer includes Spark, editor widgets or decorations.
        for (const [layer, target] of [
          [SELECTION_OUTLINE_OCCLUDER_LAYER, sceneDepth],
          [SELECTION_OUTLINE_MASK_LAYER, mask],
        ] as const) {
          camera.layers.set(layer);
          renderer.setRenderTarget(target);
          renderer.clear(false, true, false);
          renderer.render(scene, camera);
        }
      } finally {
        camera.layers.mask = previousLayers;
        scene.background = previousBackground;
        renderer.autoClear = previousAutoClear;
        renderer.shadowMap.autoUpdate = autoUpdate;
        renderer.shadowMap.needsUpdate = needsUpdate;
        renderer.setRenderTarget(previousTarget, previousFace, previousMip);
      }
    },
    dispose() {
      quad.removeFromParent();
      quad.geometry.dispose();
      material.dispose();
      mask.dispose();
      sceneDepth.dispose();
    },
  };
}
