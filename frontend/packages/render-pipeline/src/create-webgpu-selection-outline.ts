import { Color, Layers, type Camera, type Scene } from "three";
import {
  Fn,
  If,
  float,
  max,
  pass,
  screenDPR,
  screenSize,
  screenUV,
  uniform,
  vec2,
  vec4,
} from "three/tsl";
import type { Node } from "three/webgpu";
import {
  SELECTION_OUTLINE_MASK_LAYER,
  SELECTION_OUTLINE_TAP_GROUPS,
  SELECTION_OUTLINE_CSS_RADIUS,
  SELECTION_OUTLINE_AA_FRINGE,
} from "./selection-outline-constants";

export function createWebGpuSelectionOutline(
  scene: Scene,
  camera: Camera,
  opaque: ReturnType<typeof pass>,
) {
  const layers = new Layers();
  layers.set(SELECTION_OUTLINE_MASK_LAYER);
  // Match the opaque pass's depth format and sample count for an unbiased
  // comparison, including for nearly coincident occluders.
  const mask = pass(scene, camera);
  mask.setLayers(layers);
  mask.transparent = false;
  const enabled = uniform(0);
  const outlineColor = uniform(new Color());
  const updateBefore = mask.updateBefore.bind(mask);
  mask.updateBefore = (frame) =>
    enabled.value ? updateBefore(frame) : undefined;
  const maskDepth = mask.getTextureNode("depth");
  const sceneDepth = opaque.getTextureNode("depth");
  const node = Fn(() => {
    const result = vec4(0).toVar();
    If(enabled.greaterThan(0), () => {
      const visibleSelectionDepth = (uv: Node<"vec2">) => {
        const depth = maskDepth.sample(uv).r.toVar();
        return depth
          .lessThanEqual(sceneDepth.sample(uv).r)
          .select(depth, float(1));
      };
      If(visibleSelectionDepth(screenUV).greaterThanEqual(1), () => {
        const coverage = float(0).toVar();
        const targetDepth = sceneDepth.sample(screenUV).r.toVar();
        const radius = screenDPR.mul(SELECTION_OUTLINE_CSS_RADIUS);
        for (const [distance, taps] of SELECTION_OUTLINE_TAP_GROUPS) {
          const weight = radius
            .add(SELECTION_OUTLINE_AA_FRINGE)
            .sub(distance)
            .clamp(0, 1)
            .toVar();
          If(weight.greaterThan(0), () => {
            for (const [x, y] of taps) {
              const uv = screenUV.add(vec2(x, y).div(screenSize));
              const depth = visibleSelectionDepth(uv).toVar();
              If(
                depth.lessThan(1).and(depth.lessThanEqual(targetDepth)),
                () => {
                  coverage.assign(max(coverage, weight));
                },
              );
            }
          });
        }
        // The render pipeline expects premultiplied RGBA before compositing
        // with opaque geometry and the existing splat pass.
        result.assign(vec4(outlineColor.mul(coverage), coverage));
      });
    });
    return result;
  })();
  return {
    node,
    setColor(color: string) {
      outlineColor.value.set(color);
    },
    setEnabled(active: boolean) {
      enabled.value = active ? 1 : 0;
    },
    dispose() {
      mask.dispose();
    },
  };
}
