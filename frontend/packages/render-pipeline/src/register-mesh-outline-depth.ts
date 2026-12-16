import { Mesh, MeshPhysicalMaterial, type Object3D } from "three";
import { SELECTION_OUTLINE_OCCLUDER_LAYER } from "./selection-outline-constants";

/** Register the mesh surface, not its transform widgets or Gaussian proxies. */
export function registerMeshOutlineDepth(target: Object3D) {
  const marked: Mesh[] = [];
  target.traverse((object) => {
    if (!(object instanceof Mesh) || !object.geometry.hasAttribute("position"))
      return;
    const materials = Array.isArray(object.material)
      ? object.material
      : [object.material];
    if (
      !materials.some(
        (material) =>
          material.visible &&
          material.depthWrite &&
          !material.transparent &&
          !(
            material instanceof MeshPhysicalMaterial &&
            material.transmission > 0
          ),
      )
    )
      return;
    if (object.layers.isEnabled(SELECTION_OUTLINE_OCCLUDER_LAYER)) return;
    object.layers.enable(SELECTION_OUTLINE_OCCLUDER_LAYER);
    marked.push(object);
  });
  return () => {
    for (const mesh of marked)
      mesh.layers.disable(SELECTION_OUTLINE_OCCLUDER_LAYER);
  };
}
