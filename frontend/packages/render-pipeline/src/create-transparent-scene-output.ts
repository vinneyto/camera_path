import {
  color,
  Discard,
  Fn,
  mix,
  positionView,
  screenUV,
  uniform,
  vec4,
} from "three/tsl";
import type { Material } from "three";
import type { Node } from "three/webgpu";
import {
  GROUP_FOCUS_FOG_COLOR,
  GROUP_FOCUS_FOG_STRENGTH,
  GROUP_FOCUS_OUTSIDE_LAYER,
} from "./group-focus-layer";
import type { SceneRenderPipeline } from "./render-pipeline-types";

export function createTransparentSceneOutput(
  getOpaqueViewDepth: SceneRenderPipeline["getOpaqueViewDepth"],
  isGroupFocusEnabled: () => boolean,
) {
  const strength = uniform(0).onObjectUpdate(({ object }) =>
    isGroupFocusEnabled() && object?.layers.isEnabled(GROUP_FOCUS_OUTSIDE_LAYER)
      ? GROUP_FOCUS_FOG_STRENGTH
      : 0,
  );
  const fog = color(GROUP_FOCUS_FOG_COLOR);
  return (output: Node<"vec4">, material: Material) =>
    Fn(() => {
      // GLB BLEND does not write depth. Discard occluded fragments *before*
      // they enter the transparent accumulation, not by comparing its depth
      // (possibly clear) against opaque depth in the fullscreen composite.
      if (material.depthTest) {
        Discard(
          positionView.z.negate().greaterThan(getOpaqueViewDepth(screenUV)),
        );
      }
      // `getOutput` runs after NodeMaterial's optional premultiplication.
      const fogRgb = material.premultipliedAlpha ? fog.mul(output.a) : fog;
      return vec4(mix(output.rgb, fogRgb, strength), output.a);
    })();
}
