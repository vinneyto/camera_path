import { fxaa } from "three/addons/tsl/display/FXAANode.js";
import { renderOutput, rtt } from "three/tsl";
import { Vector2, type Node, type WebGPURenderer } from "three/webgpu";

export function createWebGpuFxaa(input: Node<"vec4">) {
  // FXAA estimates contrast in display space. Preserve the pipeline's
  // existing tone mapping and output transform here, before filtering RGBA.
  const texture = rtt(renderOutput(input));
  const node = fxaa(texture) as unknown as Node<"vec4">;
  const size = new Vector2();
  return {
    node,
    resize(renderer: WebGPURenderer) {
      renderer.getDrawingBufferSize(size);
      const target = texture.renderTarget;
      if (target && (target.width !== size.x || target.height !== size.y))
        target.setSize(size.x, size.y);
    },
    dispose() {
      texture.renderTarget?.dispose();
      texture.dispose();
      node.dispose();
    },
  };
}
