import { Color, Layers, type Camera, type Scene } from "three";
import {
  Fn,
  If,
  float,
  min,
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
  SELECTION_OUTLINE_FAR_TAPS,
  SELECTION_OUTLINE_HIGH_DPR,
  SELECTION_OUTLINE_MASK_LAYER,
  SELECTION_OUTLINE_NEAR_TAPS,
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
        const closest = float(1).toVar();
        const tap = ([x, y]: readonly [number, number]) => {
          const uv = screenUV.add(vec2(x, y).div(screenSize));
          closest.assign(min(closest, visibleSelectionDepth(uv)));
        };
        SELECTION_OUTLINE_NEAR_TAPS.forEach(tap);
        If(screenDPR.greaterThanEqual(SELECTION_OUTLINE_HIGH_DPR), () => {
          SELECTION_OUTLINE_FAR_TAPS.forEach(tap);
        });
        If(
          closest
            .lessThan(1)
            .and(closest.lessThanEqual(sceneDepth.sample(screenUV).r)),
          () => {
            result.assign(vec4(outlineColor, 1));
          },
        );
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
