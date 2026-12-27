import { Plane, Raycaster, Vector2, Vector3, type Camera } from "three";

export function createExplodedDrag(
  camera: Camera,
  center: Vector3,
  anchor: Vector3,
  start: Vector2,
) {
  camera.updateWorldMatrix(true, false);
  const right = new Vector3()
    .setFromMatrixColumn(camera.matrixWorld, 0)
    .normalize();
  const up = new Vector3()
    .setFromMatrixColumn(camera.matrixWorld, 1)
    .normalize();
  const plane = new Plane().setFromNormalAndCoplanarPoint(
    camera.getWorldDirection(new Vector3()),
    center,
  );
  const projected = anchor.clone().project(camera);
  // Raycast the center of the grabbed handle, not the edge where it was
  // pressed. This fixed screen-space grab offset is NOT subtracted from the
  // radius: the resulting handle ray's absolute distance from center is used.
  const grab = new Vector2(projected.x, projected.y).sub(start);
  const caster = new Raycaster();
  const hit = new Vector3();
  const ndc = new Vector2();
  return {
    sample(pointer: Vector2) {
      camera.updateWorldMatrix(true, false);
      caster.setFromCamera(ndc.copy(pointer).add(grab), camera);
      if (!caster.ray.intersectPlane(plane, hit)) return null;
      const roundoff =
        32 *
        Number.EPSILON *
        Math.max(1, center.length(), caster.ray.origin.distanceTo(center));
      hit.sub(center);
      return hit.length() <= roundoff
        ? new Vector2()
        : new Vector2(hit.dot(right), hit.dot(up));
    },
    worldPoint(offset: Vector2, target: Vector3) {
      return target
        .copy(center)
        .addScaledVector(right, offset.x)
        .addScaledVector(up, offset.y);
    },
  };
}
