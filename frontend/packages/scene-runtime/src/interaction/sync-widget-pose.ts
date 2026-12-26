import type { Object3D } from "three";
import { getWidgetWorldRotation } from "./get-widget-world-rotation";
import type { WidgetPose } from "./widget-types";

export function syncWidgetPose(proxy: Object3D, pose: WidgetPose) {
  const { transform, parentMatrix } = pose;
  if (transform.local_matrix)
    proxy.position.fromArray(transform.local_matrix, 12);
  else proxy.position.fromArray(transform.position);
  proxy.position.applyMatrix4(parentMatrix);
  proxy.quaternion.copy(getWidgetWorldRotation(pose));
  proxy.scale.setScalar(1);
  proxy.updateMatrixWorld(true);
}
