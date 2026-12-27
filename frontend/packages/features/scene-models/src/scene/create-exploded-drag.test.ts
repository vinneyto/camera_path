import { PerspectiveCamera, Vector2, Vector3 } from "three";
import { describe, expect, it } from "vitest";
import { createExplodedDrag } from "./create-exploded-drag";

const center = new Vector3(3, -1, 4);
function obliqueCamera() {
  const camera = new PerspectiveCamera(49, 1.8, 0.1, 200);
  camera.position.set(13, 5, 23);
  camera.lookAt(2, 3, -1);
  camera.setViewOffset(900, 600, 70, 40, 900, 600);
  camera.updateMatrixWorld(true);
  return camera;
}
function project(camera: PerspectiveCamera, world: Vector3) {
  const projected = world.clone().project(camera);
  return new Vector2(projected.x, projected.y);
}

describe("exploded group drag", () => {
  it("takes the unsigned world-metre radius on the initial camera-facing plane in every direction", () => {
    const camera = obliqueCamera();
    const drag = createExplodedDrag(
      camera,
      center,
      center,
      project(camera, center),
    );
    const right = new Vector3().setFromMatrixColumn(camera.matrixWorld, 0);
    const up = new Vector3().setFromMatrixColumn(camera.matrixWorld, 1);
    for (const [x, y] of [
      [2, 0],
      [-2, 0],
      [0, 2],
      [1.2, -1.6],
    ]) {
      const point = center
        .clone()
        .addScaledVector(right, x)
        .addScaledVector(up, y);
      expect(drag.sample(project(camera, point))!.length()).toBeCloseTo(2, 10);
    }
    camera.position.set(-5, 7, 17);
    camera.lookAt(center);
    camera.updateMatrixWorld(true);
    // This point is on the OLD plane, not the new camera-facing plane.
    const point = center.clone().addScaledVector(right, -2);
    expect(drag.sample(project(camera, point))!.length()).toBeCloseTo(2, 10);
  });

  it("preserves the grab offset without adding a dead zone or changing the absolute handle radius", () => {
    const camera = obliqueCamera();
    const right = new Vector3().setFromMatrixColumn(camera.matrixWorld, 0);
    const anchor = center.clone().addScaledVector(right, 1.75);
    const grab = new Vector2(0.018, -0.012);
    const start = project(camera, anchor).add(grab);
    const drag = createExplodedDrag(camera, center, anchor, start);
    expect(drag.sample(start)!.length()).toBeCloseTo(1.75, 10);
    const moved = center.clone().addScaledVector(right, 1.7501);
    expect(drag.sample(project(camera, moved).add(grab))!.length()).toBeCloseTo(
      1.7501,
      10,
    );
    expect(drag.sample(project(camera, center).add(grab))!.length()).toBe(0);
  });
});
