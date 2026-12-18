import { Matrix4, type Camera } from "three";
import type { ViewerCamera } from "./agent-viewer-api";

export function applyViewerCamera(camera: Camera, value: ViewerCamera) {
  camera.matrixWorldInverse.fromArray(value.view);
  camera.matrixWorld.copy(camera.matrixWorldInverse).invert();
  camera.matrix.copy(camera.matrixWorld);
  camera.matrix.decompose(camera.position, camera.quaternion, camera.scale);
  camera.matrixAutoUpdate = false;
  camera.matrixWorldAutoUpdate = false;
  camera.projectionMatrix.fromArray(value.projection);
  if (value.ndcDepth === "zero_to_one") {
    // Convert clip-space z from [0,w] into [-w,w], preserving the x/y/lens offset.
    camera.projectionMatrix.premultiply(
      new Matrix4().set(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 2, -1, 0, 0, 0, 1),
    );
  }
  camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
}
