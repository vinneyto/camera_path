import { fxaa } from "three/addons/tsl/display/FXAANode.js";
import { renderOutput, rtt, vec4 } from "three/tsl";
import {
  Vector2,
  type Node,
  type NodeMaterial,
  type WebGPURenderer,
} from "three/webgpu";

export function createWebGpuFxaa(input: Node<"vec4">) {
  // FXAA estimates contrast in display space. Preserve the pipeline's
  // existing tone mapping and output transform here, before filtering RGBA.
  const display = renderOutput(input);
  // Three's FXAA estimates luminance from RGB alone. This linear encoding
  // includes coverage in that estimate and commutes with bilinear sampling.
  const texture = rtt(vec4(display.rgb.add(display.a).mul(0.5), display.a));
  const filtered = fxaa(texture) as unknown as Node<"vec4">;
  const node = vec4(filtered.rgb.mul(2).sub(filtered.a).max(0), filtered.a);
  // RTTNode owns the QuadMesh material in the pinned Three version.
  const material = (
    texture as unknown as { _quadMesh: { material: NodeMaterial } }
  )._quadMesh.material;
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
      material.dispose();
      texture.dispose();
      filtered.dispose();
      node.dispose();
    },
  };
}
