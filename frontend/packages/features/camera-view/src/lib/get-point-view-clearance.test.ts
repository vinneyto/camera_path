import { PerspectiveCamera, Raycaster, Vector2, Vector3 } from "three";
import { expect, it } from "vitest";
import { applyCameraViewOffset } from "./apply-camera-view-offset";
import { getPointViewClearance } from "./get-point-view-clearance";

const width = 400;
const height = 800;
const timeline = 180;

it("leaves a high marker at the timeline offset, and only shifts a covered marker", () => {
  const camera = new PerspectiveCamera(42, width / height, 0.01, 100);
  camera.position.set(4, 2, 6);
  camera.lookAt(0, 0, 0);
  camera.updateWorldMatrix(true, false);
  const position = camera.position.clone();
  const rotation = camera.quaternion.clone();

  applyCameraViewOffset(camera, width, height, timeline);
  const sheetTop = 450;
  const high = new Vector3(0, 0.4, 0.95).unproject(camera);
  const low = new Vector3(0, -0.6, 0.95).unproject(camera);
  expect(
    getPointViewClearance(camera, high.toArray(), height, timeline, sheetTop),
  ).toBe(0);
  const needed = getPointViewClearance(
    camera,
    low.toArray(),
    height,
    timeline,
    sheetTop,
  );
  expect(needed).toBeCloseTo(216);
  applyCameraViewOffset(camera, width, height, timeline, needed);

  const projected = low.clone().project(camera);
  expect(((1 - projected.y) * height) / 2).toBeCloseTo(sheetTop - 26);
  expect(
    getPointViewClearance(camera, low.toArray(), height, timeline, sheetTop),
  ).toBeCloseTo(needed);
  const keyboard = getPointViewClearance(
    camera,
    low.toArray(),
    height,
    timeline,
    270,
  );
  expect(keyboard - needed).toBeCloseTo(180);

  const raycaster = new Raycaster();
  raycaster.setFromCamera(new Vector2(projected.x, projected.y), camera);
  expect(raycaster.ray.distanceToPoint(low)).toBeCloseTo(0);
  expect(camera.position).toEqual(position);
  expect(camera.quaternion.equals(rotation)).toBe(true);

  applyCameraViewOffset(camera, width, height, timeline);
  expect(camera.view?.offsetY).toBe(timeline / 2);
});
