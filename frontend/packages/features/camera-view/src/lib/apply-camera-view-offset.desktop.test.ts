import { PerspectiveCamera, Raycaster, Vector2, Vector3 } from "three";
import { expect, it } from "vitest";
import { applyCameraViewOffset } from "./apply-camera-view-offset";

const width = 1200;
const height = 800;
const timeline = 180;
const x = (pin: Vector3, camera: PerspectiveCamera) =>
  ((1 + pin.clone().project(camera).x) * width) / 2;

it("corrects a partially covered marker once, and restores only the horizontal correction", () => {
  const camera = new PerspectiveCamera(42, width / height, 0.01, 100);
  camera.position.set(1, 2, 3);
  camera.rotation.set(0.1, 0.2, 0.3);
  camera.zoom = 1.2;
  camera.filmOffset = 2;
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld();
  const pose = camera.matrixWorld.clone();
  const pin = new Vector3(-1, 0, -5).applyMatrix4(pose);
  const world = pin.clone();
  applyCameraViewOffset(camera, width, height, timeline);
  const baseline = camera.projectionMatrix.clone();
  const baselineInverse = camera.projectionMatrixInverse.clone();
  const lens = {
    aspect: camera.aspect,
    fov: camera.fov,
    zoom: camera.zoom,
    view: { ...camera.view },
  };
  const baselinePin = pin.clone().project(camera);
  const pinX = x(pin, camera);
  const panel = {
    position: pin,
    left: 12,
    right: pinX + 10,
    top: 12,
    bottom: height - timeline,
    markerHalfWidth: 14,
    markerHalfHeight: 14,
  };
  applyCameraViewOffset(camera, width, height, timeline, undefined, {
    ...panel,
    right: pinX - 15,
  });
  expect(camera.projectionMatrix.equals(baseline)).toBe(true);
  // Only the outside selection outline intersects (glyph radius 14, painted
  // radius 16). The correction must still leave the entire painted pin free.
  const outlinePanel = {
    ...panel,
    right: pinX - 15,
    markerHalfWidth: 16,
    markerHalfHeight: 16,
  };
  applyCameraViewOffset(
    camera,
    width,
    height,
    timeline,
    undefined,
    outlinePanel,
  );
  expect(x(pin, camera)).toBeCloseTo((width + outlinePanel.right) / 2);
  // The marker center clears the panel, but its edge is covered.
  const edgePanel = { ...panel, right: pinX - 10 };
  applyCameraViewOffset(camera, width, height, timeline, undefined, edgePanel);
  expect(x(pin, camera)).toBeCloseTo((width + edgePanel.right) / 2);
  expect(pin.clone().project(camera).y).toBeCloseTo(baselinePin.y);
  applyCameraViewOffset(camera, width, height, timeline, undefined, edgePanel);
  expect(x(pin, camera)).toBeCloseTo((width + edgePanel.right) / 2);
  applyCameraViewOffset(camera, width, height, timeline, undefined, panel);
  expect(x(pin, camera)).toBeCloseTo((width + panel.right) / 2);
  expect(camera.matrixWorld.equals(pose)).toBe(true);
  expect(pin.equals(world)).toBe(true);
  expect(camera).toMatchObject(lens);
  const projected = pin.clone().project(camera);
  const raycaster = new Raycaster();
  raycaster.setFromCamera(new Vector2(projected.x, projected.y), camera);
  expect(raycaster.ray.distanceToPoint(pin)).toBeCloseTo(0, 10);
  applyCameraViewOffset(camera, width, height, timeline, undefined, {
    ...panel,
    right: pinX - 15,
  });
  expect(camera.projectionMatrix.equals(baseline)).toBe(true);
  expect(camera.projectionMatrixInverse.equals(baselineInverse)).toBe(true);
  applyCameraViewOffset(camera, width, height, timeline, undefined, edgePanel);
  applyCameraViewOffset(camera, width, height, timeline);
  expect(camera.projectionMatrix.equals(baseline)).toBe(true);
  expect(camera.projectionMatrixInverse.equals(baselineInverse)).toBe(true);
});

it("does not shift a marker that passes above the actual panel or is behind the camera", () => {
  const camera = new PerspectiveCamera(42, width / height, 0.01, 100);
  const panel = {
    left: 12,
    right: 350,
    top: 100,
    bottom: 620,
    markerHalfWidth: 16,
    markerHalfHeight: 16,
  };
  const above = new Vector3(-1.5, 1.4, -4);
  const baseline = camera.projectionMatrix.clone();
  for (const position of [above, new Vector3(1, 0, 5)]) {
    applyCameraViewOffset(camera, width, height, 0, undefined, {
      ...panel,
      position,
    });
    expect(camera.projectionMatrix.equals(baseline)).toBe(true);
  }
});
