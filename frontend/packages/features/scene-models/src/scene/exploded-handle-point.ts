import { Vector3, type Camera, type Vector2 } from "three";

export function explodedHandlePoint(
  camera: Camera,
  center: Vector3,
  offset: Vector2 | null,
  target: Vector3,
) {
  target.copy(center);
  if (!offset) return target;
  const axis = new Vector3();
  target.addScaledVector(
    axis.setFromMatrixColumn(camera.matrixWorld, 0).normalize(),
    offset.x,
  );
  return target.addScaledVector(
    axis.setFromMatrixColumn(camera.matrixWorld, 1).normalize(),
    offset.y,
  );
}
