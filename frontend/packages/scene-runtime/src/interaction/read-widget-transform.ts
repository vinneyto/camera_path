import type { SceneObjectTransform } from "@camera-path/types/scene-object-transform";
import type { SceneWidgetMode } from "@camera-path/types/editor-state";
import { Matrix4, Quaternion, Vector3, type Object3D } from "three";
import type { WidgetPose } from "./widget-types";

/** Read only the edited local component. Never decompose a scaled/sheared world matrix. */
export function readWidgetTransform(
  proxy: Object3D,
  pose: WidgetPose,
  mode: SceneWidgetMode,
): SceneObjectTransform {
  const { transform, parentMatrix, parentRotation } = pose;
  if (transform.local_matrix) {
    const local = new Matrix4().fromArray(transform.local_matrix);
    const origin = new Vector3().setFromMatrixPosition(local);
    if (mode === "position") {
      // Transform the displacement, not the absolute point, back to local
      // coordinates. Keep the original basis entries bit-for-bit.
      const start = origin.clone().applyMatrix4(parentMatrix);
      const inverseBasis = parentMatrix.clone().setPosition(0, 0, 0).invert();
      origin.add(proxy.position.clone().sub(start).applyMatrix4(inverseBasis));
      local.setPosition(origin);
    } else {
      // Conjugate the world rotation by the exact parent basis. The proxy's
      // quaternion only defines visual axes; it is not the authored basis.
      const start = parentRotation
        .clone()
        .multiply(new Quaternion(...transform.quaternion))
        .normalize();
      const delta = proxy.quaternion
        .clone()
        .multiply(start.invert())
        .normalize();
      const parentBasis = parentMatrix.clone().setPosition(0, 0, 0);
      local
        .setPosition(0, 0, 0)
        .premultiply(parentBasis)
        .premultiply(new Matrix4().makeRotationFromQuaternion(delta))
        .premultiply(parentBasis.invert())
        .setPosition(origin);
    }
    return {
      ...transform,
      position: origin.toArray(),
      local_matrix: Array.from(local.elements),
    };
  }
  return {
    position:
      mode === "position"
        ? proxy.position
            .clone()
            .applyMatrix4(parentMatrix.clone().invert())
            .toArray()
        : [...transform.position],
    quaternion:
      mode === "rotation"
        ? parentRotation
            .clone()
            .invert()
            .multiply(proxy.quaternion)
            .normalize()
            .toArray()
        : new Quaternion(...transform.quaternion).normalize().toArray(),
    scale: [...transform.scale],
  };
}
