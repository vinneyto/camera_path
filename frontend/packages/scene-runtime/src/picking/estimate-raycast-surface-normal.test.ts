import {
  DoubleSide,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  Raycaster,
  Vector3,
} from "three";
import { expect, it } from "vitest";
import { estimateRaycastSurfaceNormal } from "./estimate-raycast-surface-normal";

it.each([0.75, -0.5])(
  "fits a surface plane from neighbouring hit points (%f)",
  (angle) => {
    const mesh = new Mesh(
      new PlaneGeometry(4, 4),
      new MeshBasicMaterial({ side: DoubleSide }),
    );
    mesh.rotation.y = angle;
    mesh.position.z = -4;
    mesh.updateMatrixWorld();
    const raycaster = new Raycaster(new Vector3(), new Vector3(0, 0, -1));
    const { point } = raycaster.intersectObject(mesh)[0];
    const normal = estimateRaycastSurfaceNormal(mesh, raycaster.ray, point);
    expect(normal).not.toBeNull();
    expect(
      new Vector3(...normal!).distanceTo(
        new Vector3(0, 0, 1).applyEuler(mesh.rotation),
      ),
    ).toBeCloseTo(0);
    mesh.geometry.dispose();
    mesh.material.dispose();
  },
);

it("declines an isolated hit instead of guessing a camera-facing normal", () => {
  const mesh = new Mesh(
    new PlaneGeometry(0.001, 0.001),
    new MeshBasicMaterial(),
  );
  mesh.position.z = -4;
  mesh.updateMatrixWorld();
  const raycaster = new Raycaster(new Vector3(), new Vector3(0, 0, -1));
  const { point } = raycaster.intersectObject(mesh)[0];
  expect(estimateRaycastSurfaceNormal(mesh, raycaster.ray, point)).toBeNull();
  mesh.geometry.dispose();
  mesh.material.dispose();
});
