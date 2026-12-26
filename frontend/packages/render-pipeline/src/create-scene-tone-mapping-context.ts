import { LinearSRGBColorSpace, type ToneMapping } from "three";
import {
  context,
  mediumpModelViewMatrix,
  renderOutput,
  toneMapping,
  toneMappingExposure,
  vec4,
} from "three/tsl";
import type { Node, NodeBuilder, RenderTarget } from "three/webgpu";

type OutputBuilder = Pick<NodeBuilder, "material"> & {
  renderer: Pick<NodeBuilder["renderer"], "getRenderTarget">;
};

export function createSceneToneMappingContext(
  mode: ToneMapping | undefined,
  target: RenderTarget,
  finish?: (
    output: Node<"vec4">,
    material: OutputBuilder["material"],
  ) => Node<"vec4">,
) {
  return context({
    // Three's material observer can skip updates on otherwise-static meshes.
    // An explicit model-view context opts into object updates. Use the same
    // matrix expression the default path would choose, without changing poses.
    ...(finish && { modelViewMatrix: mediumpModelViewMatrix }),
    getOutput(output: Node<"vec4">, builder: OutputBuilder) {
      const { material, renderer } = builder;
      // Shadow/transmission passes can render inside a color pass. Only map
      // fragments bound for that pass's target and honor the material opt-out.
      if (renderer.getRenderTarget() !== target) return output;
      const mapped =
        mode !== undefined && material.toneMapped
          ? material.premultipliedAlpha
            ? renderOutput(output, mode, LinearSRGBColorSpace)
            : vec4(toneMapping(mode, toneMappingExposure, output).rgb, output.a)
          : output;
      return finish ? finish(mapped, material) : mapped;
    },
  });
}
