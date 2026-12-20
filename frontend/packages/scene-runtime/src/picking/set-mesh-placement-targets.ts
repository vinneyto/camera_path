import { Mesh, type Object3D } from "three";

/** Register only intersectable meshes; the event group remains the R3F owner. */
export function setMeshPlacementTargets(root: Object3D, enabled: boolean) {
  root.traverse((object) => {
    if (object instanceof Mesh) object.userData.sceneSurfacePickable = enabled;
  });
}
