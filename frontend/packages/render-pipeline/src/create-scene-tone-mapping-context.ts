import { LinearSRGBColorSpace, type ToneMapping } from "three";
import {
  context,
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
  mode: ToneMapping,
  target: RenderTarget,
) {
  return context({
    getOutput(output: Node<"vec4">, builder: OutputBuilder) {
      const { material, renderer } = builder;
      // Shadow/transmission passes can render inside a color pass. Only map
      // fragments bound for that pass's target and honor the material opt-out.
      if (!material.toneMapped || renderer.getRenderTarget() !== target)
        return output;

      return material.premultipliedAlpha
        ? renderOutput(output, mode, LinearSRGBColorSpace)
        : vec4(toneMapping(mode, toneMappingExposure, output).rgb, output.a);
    },
  });
}
