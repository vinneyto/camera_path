import { PerspectiveCamera, Vector3 } from "three";
import { describe, expect, it } from "vitest";

import { applyCameraViewOffset } from "@camera-path/feature-camera-view/lib/apply-camera-view-offset";

const VIEWPORT_WIDTH = 1200;
const VIEWPORT_HEIGHT = 800;

function projectedScreenY(camera: PerspectiveCamera) {
  const projected = new Vector3(0, 0, -1).project(camera);
  return ((1 - projected.y) * VIEWPORT_HEIGHT) / 2;
}

describe("applyCameraViewOffset", () => {
  it("moves the principal point to the center of the unobscured height", () => {
    const camera = new PerspectiveCamera(
      42,
      VIEWPORT_WIDTH / VIEWPORT_HEIGHT,
      0.01,
      100,
    );

    applyCameraViewOffset(camera, VIEWPORT_WIDTH, VIEWPORT_HEIGHT, 200);

    expect(projectedScreenY(camera)).toBeCloseTo(300);
  });

  it("restores the centered projection without accumulating an offset", () => {
    const camera = new PerspectiveCamera(
      42,
      VIEWPORT_WIDTH / VIEWPORT_HEIGHT,
      0.01,
      100,
    );

    applyCameraViewOffset(camera, VIEWPORT_WIDTH, VIEWPORT_HEIGHT, 200);
    applyCameraViewOffset(camera, VIEWPORT_WIDTH, VIEWPORT_HEIGHT, 0);
    applyCameraViewOffset(camera, VIEWPORT_WIDTH, VIEWPORT_HEIGHT, 0);

    expect(camera.view?.enabled).toBe(false);
    expect(projectedScreenY(camera)).toBeCloseTo(VIEWPORT_HEIGHT / 2);
  });

  it("clamps an overlay taller than the viewport", () => {
    const camera = new PerspectiveCamera(
      42,
      VIEWPORT_WIDTH / VIEWPORT_HEIGHT,
      0.01,
      100,
    );

    applyCameraViewOffset(
      camera,
      VIEWPORT_WIDTH,
      VIEWPORT_HEIGHT,
      VIEWPORT_HEIGHT * 2,
    );

    expect(projectedScreenY(camera)).toBeCloseTo(0);
  });

  it("centers an off-axis pin without changing the camera pose or horizontal projection", () => {
    const camera = new PerspectiveCamera(42, 1.5, 0.01, 100);
    camera.position.set(1, 2, 3);
    camera.rotation.set(0.1, 0.2, 0);
    camera.updateMatrixWorld();
    const pin = new Vector3(0.5, -1.5, -5).applyMatrix4(camera.matrixWorld);
    const pose = camera.matrixWorld.clone();
    const before = pin.clone().project(camera);
    const focus = { position: pin, top: 60, bottom: 300, markerHalfHeight: 14 };

    applyCameraViewOffset(camera, VIEWPORT_WIDTH, VIEWPORT_HEIGHT, 200, focus);
    applyCameraViewOffset(camera, VIEWPORT_WIDTH, VIEWPORT_HEIGHT, 200, focus);

    const after = pin.clone().project(camera);
    expect((1 - after.y) * 400).toBeCloseTo(180);
    expect(after.x).toBeCloseTo(before.x);
    expect(after.z).toBeCloseTo(before.z);
    expect(camera.matrixWorld.equals(pose)).toBe(true);
  });

  it.each([
    { bottomInset: 0, markerHalfHeight: 16 },
    { bottomInset: 200, markerHalfHeight: 14 },
  ])(
    "shifts only a clipped marker and restores baseline (timeline inset $bottomInset)",
    ({ bottomInset, markerHalfHeight }) => {
      const camera = new PerspectiveCamera(42, 1.5, 0.01, 100);
      const position = new Vector3(0, -0.3, -2);
      const screenY = () => (1 - position.clone().project(camera).y) * 400;
      const project = (top: number, bottom: number) =>
        applyCameraViewOffset(
          camera,
          VIEWPORT_WIDTH,
          VIEWPORT_HEIGHT,
          bottomInset,
          {
            position,
            top,
            bottom,
            markerHalfHeight,
          },
        );

      applyCameraViewOffset(
        camera,
        VIEWPORT_WIDTH,
        VIEWPORT_HEIGHT,
        bottomInset,
      );
      const baseline = camera.projectionMatrix.clone();
      const baselineY = screenY();

      project(0, baselineY + markerHalfHeight + 1);
      expect(camera.projectionMatrix.equals(baseline)).toBe(true);

      // The center still fits, but the lower edge is behind the sheet.
      const sheetTop = baselineY + markerHalfHeight - 1;
      project(0, sheetTop);
      expect(screenY()).toBeCloseTo(sheetTop / 2);
      project(0, sheetTop);
      expect(screenY()).toBeCloseTo(sheetTop / 2);

      project(50, sheetTop - 60);
      expect(screenY()).toBeCloseTo((sheetTop - 10) / 2);
      project(0, baselineY + markerHalfHeight + 1);
      expect(camera.projectionMatrix.equals(baseline)).toBe(true);

      project(0, sheetTop);
      applyCameraViewOffset(
        camera,
        VIEWPORT_WIDTH,
        VIEWPORT_HEIGHT,
        bottomInset,
      );
      expect(camera.projectionMatrix.equals(baseline)).toBe(true);
    },
  );
});
