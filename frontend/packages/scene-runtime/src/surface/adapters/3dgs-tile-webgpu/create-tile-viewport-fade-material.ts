import type { Material } from "three";
import type { Node, NodeMaterial, WebGPURenderer } from "three/webgpu";
import { output, uniform, vec3, vec4 } from "three/tsl";
import type { ViewportFadeMaterial } from "../../model/viewport-fade-material";

export function createTileViewportFadeMaterial(
  renderer: WebGPURenderer,
  authored: Material,
): ViewportFadeMaterial | undefined {
  // This method exists on Three's NodeLibrary but is missing from its typings.
  const library = renderer.library as typeof renderer.library & {
    fromMaterial(material: Material): NodeMaterial | null;
  };
  const base = library.fromMaterial(authored);
  if (!base) return;
  const material = base.clone();
  const alpha = uniform(1);
  const cutoff = uniform(authored.alphaTest);
  const authoredOutput = (base.outputNode ?? output) as Node<"vec4">;
  const fadeOutput = vec4(vec3(authoredOutput), alpha);

  return {
    material,
    apply(factor) {
      // Refresh the converted material just as NodeLibrary would; retain its
      // node defaults instead of copying undefined fields from a plain material.
      if (base !== authored) Object.assign(base, authored);
      material.copy(base);
      material.transparent = true;
      material.depthWrite = false;
      material.premultipliedAlpha = false;
      // Make the cutoff part of the node graph so opaque and masked fades
      // cannot share a shader that has no discard operation.
      material.alphaTestNode =
        base.alphaTestNode ?? (authored.alphaTest > 0 ? cutoff : null);
      cutoff.value = authored.alphaTest;
      material.outputNode = fadeOutput;
      alpha.value = factor;
    },
  };
}
