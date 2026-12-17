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
  };
  const baselinePin = pin.clone().project(camera);
  const pinX = x(pin, camera);
  const panel = {
    side: "left" as const,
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
  expect(camera.view).toMatchObject({
    enabled: true,
    fullWidth: width,
    fullHeight: height,
    width,
    height,
    offsetX: expect.any(Number),
    offsetY: timeline / 2,
  });
  expect(camera.view?.offsetX).toBeCloseTo(pinX - (width + panel.right) / 2);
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
    side: "left" as const,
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

it.each([0, timeline])(
  "always reframes a clear point, restores defaults on toggle/close and stays stable (timeline %s)",
  (inset) => {
    const camera = new PerspectiveCamera(50, width / height, 0.1, 200);
    camera.zoom = 1.3;
    camera.filmOffset = -3;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    const pin = new Vector3(1, 0, -6);
    const panel = {
      side: "left" as const,
      position: pin,
      left: 12,
      right: 350,
      top: 12,
      bottom: height - inset,
      markerHalfWidth: 16,
      markerHalfHeight: 16,
    };
    applyCameraViewOffset(camera, width, height, inset);
    const baseline = camera.projectionMatrix.clone();
    const baselineX = x(pin, camera);
    expect(baselineX).toBeGreaterThan(panel.right + panel.markerHalfWidth);
    const pose = camera.matrixWorld.clone();
    applyCameraViewOffset(camera, width, height, inset, undefined, panel);
    expect(camera.projectionMatrix.equals(baseline)).toBe(true);
    const always = { ...panel, alwaysReframe: true };
    const target = (width + panel.right) / 2;
    applyCameraViewOffset(camera, width, height, inset, undefined, always);
    expect(x(pin, camera)).toBeCloseTo(target, 10);
    const corrected = camera.projectionMatrix.clone();
    for (let i = 0; i < 10; i++) {
      applyCameraViewOffset(camera, width, height, inset, undefined, always);
      expect(camera.projectionMatrix.equals(corrected)).toBe(true);
    }
    expect(camera.matrixWorld.equals(pose)).toBe(true);
    expect(camera.view?.offsetX).toBeCloseTo(baselineX - target);
    expect(camera.view?.offsetY).toBe(inset / 2);
    // Switch to a different comment while the panel stays open.
    const other = new Vector3(-1, 0.2, -6);
    applyCameraViewOffset(camera, width, height, inset, undefined, {
      ...always,
      position: other,
    });
    expect(x(other, camera)).toBeCloseTo(target, 10);
    applyCameraViewOffset(camera, width, height, inset, undefined, panel);
    expect(camera.projectionMatrix.equals(baseline)).toBe(true);
    applyCameraViewOffset(camera, width, height, inset, undefined, always);
    applyCameraViewOffset(camera, width, height, inset);
    expect(camera.projectionMatrix.equals(baseline)).toBe(true);
    expect(camera.view?.enabled ? camera.view.offsetX : 0).toBe(0);
  },
);

it("uses the current camera and viewport after orbit and resize; does not frame invalid or unfit points", () => {
  const camera = new PerspectiveCamera(45, width / height, 0.1, 100);
  camera.position.set(1, 1, 5);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  const position = new Vector3(0, 0, 0);
  const panel = {
    side: "left" as const,
    position,
    left: 12,
    right: 350,
    top: 12,
    bottom: 600,
    markerHalfWidth: 16,
    markerHalfHeight: 16,
    alwaysReframe: true,
  };
  applyCameraViewOffset(camera, width, height, 0, undefined, panel);
  expect(x(position, camera)).toBeCloseTo((width + panel.right) / 2);
  camera.position.set(3, 2, 6);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  const newWidth = 1000;
  const newHeight = 700;
  applyCameraViewOffset(camera, newWidth, newHeight, 100, undefined, panel);
  expect(camera.view).toMatchObject({
    fullWidth: newWidth,
    fullHeight: newHeight,
    width: newWidth,
    height: newHeight,
    offsetY: 50,
  });
  expect(((position.clone().project(camera).x + 1) * newWidth) / 2).toBeCloseTo(
    (newWidth + panel.right) / 2,
  );
  for (const invalid of [
    {
      ...panel,
      position: new Vector3(0, 0, 10).applyMatrix4(camera.matrixWorld),
    },
    {
      ...panel,
      position: new Vector3(0, 100, -10).applyMatrix4(camera.matrixWorld),
    },
    { ...panel, right: newWidth - 10 },
  ]) {
    applyCameraViewOffset(camera, newWidth, newHeight, 100, undefined, invalid);
    expect(camera.view?.offsetX).toBe(0);
    expect(camera.view?.offsetY).toBe(50);
  }
});

it.each([false, true])(
  "recomputes the free-area center from either dock with Always reframe=%s",
  (alwaysReframe) => {
    const camera = new PerspectiveCamera(50, width / height, 0.1, 200);
    camera.updateMatrixWorld();
    const pose = camera.matrixWorld.clone();
    const leftPin = new Vector3(-2.7, 0, -6);
    const rightPin = new Vector3(2.7, 0, -6);
    const clearPin = new Vector3(0, 0, -6);
    const common = {
      top: 12,
      bottom: height - timeline,
      markerHalfWidth: 16,
      markerHalfHeight: 16,
      alwaysReframe,
    };
    const left = { ...common, side: "left" as const, left: 12, right: 360 };
    const right = { ...common, side: "right" as const, left: 850, right: 1188 };
    applyCameraViewOffset(camera, width, height, timeline);
    const baseline = camera.projectionMatrix.clone();
    const baselineX = [leftPin, rightPin, clearPin].map((p) => x(p, camera));
    const baselineY = leftPin.clone().project(camera).y;
    expect(baselineX[0]).toBeLessThan(left.right);
    expect(baselineX[1]).toBeGreaterThan(right.left);
    for (const [i, position] of [leftPin, rightPin, clearPin].entries()) {
      for (const panel of [left, right, left, right]) {
        const covered = panel.side === "left" ? i === 0 : i === 1;
        const expected =
          alwaysReframe || covered
            ? panel.side === "left"
              ? (panel.right + width) / 2
              : panel.left / 2
            : baselineX[i];
        for (let frame = 0; frame < 4; frame++) {
          applyCameraViewOffset(camera, width, height, timeline, undefined, {
            ...panel,
            position,
          });
          expect(x(position, camera)).toBeCloseTo(expected, 9);
        }
        expect(camera.view?.offsetY).toBe(timeline / 2);
        expect(position.clone().project(camera).y).toBeCloseTo(baselineY);
        const ray = new Raycaster();
        const projected = position.clone().project(camera);
        ray.setFromCamera(new Vector2(projected.x, projected.y), camera);
        expect(ray.ray.distanceToPoint(position)).toBeCloseTo(0, 10);
        expect(camera.matrixWorld.equals(pose)).toBe(true);
      }
    }
    applyCameraViewOffset(camera, width, height, timeline);
    expect(camera.projectionMatrix.equals(baseline)).toBe(true);
    expect(camera.view?.offsetX).toBe(0);
    expect(camera.view?.offsetY).toBe(timeline / 2);
  },
);

it("uses the right panel's measured left edge, including outline-only coverage and resize", () => {
  const camera = new PerspectiveCamera(50, width / height, 0.1, 200);
  camera.updateMatrixWorld();
  const pin = new Vector3(1.7, 0, -6);
  applyCameraViewOffset(camera, width, height, timeline);
  const pinX = x(pin, camera);
  const panel = {
    position: pin,
    side: "right" as const,
    left: pinX + 15,
    right: width - 12,
    top: 12,
    bottom: height - timeline,
    markerHalfWidth: 14,
    markerHalfHeight: 14,
  };
  applyCameraViewOffset(camera, width, height, timeline, undefined, panel);
  expect(camera.view?.offsetX).toBe(0);
  applyCameraViewOffset(camera, width, height, timeline, undefined, {
    ...panel,
    markerHalfWidth: 16,
    markerHalfHeight: 16,
  });
  expect(x(pin, camera)).toBeCloseTo(panel.left / 2);
  const newWidth = 1000;
  const newHeight = 700;
  const measured = {
    ...panel,
    left: 712,
    right: 988,
    bottom: newHeight - timeline,
    alwaysReframe: true,
  };
  applyCameraViewOffset(
    camera,
    newWidth,
    newHeight,
    timeline,
    undefined,
    measured,
  );
  expect(((pin.clone().project(camera).x + 1) * newWidth) / 2).toBeCloseTo(
    measured.left / 2,
  );
  expect(camera.view).toMatchObject({
    fullWidth: newWidth,
    fullHeight: newHeight,
    offsetY: timeline / 2,
  });
  applyCameraViewOffset(camera, newWidth, newHeight, timeline, undefined, {
    ...measured,
    left: 15,
  });
  expect(camera.view?.offsetX).toBe(0);
  expect(camera.view?.offsetY).toBe(timeline / 2);
});
it.each([
  [14, "left"],
  [height - timeline - 2, "left"],
  [14, "right"],
  [height - timeline - 2, "right"],
] as const)(
  "unveils a partially clipped marker at CSS y=%s from the %s dock without moving it vertically",
  (pinY, side) => {
    const camera = new PerspectiveCamera(50, width / height, 0.1, 100);
    camera.updateMatrixWorld();
    const panel = {
      side,
      left: side === "left" ? 12 : width - 350,
      right: side === "left" ? 350 : width - 12,
      top: 12,
      bottom: height - timeline - 12,
      markerHalfWidth: 16,
      markerHalfHeight: 16,
    };
    applyCameraViewOffset(camera, width, height, timeline);
    const pinX = side === "left" ? 200 : width - 200;
    const pin = new Vector3(
      (pinX / width) * 2 - 1,
      1 - (pinY / height) * 2,
      0,
    ).unproject(camera);
    const baselineY = pin.clone().project(camera).y;
    for (const alwaysReframe of [false, true]) {
      applyCameraViewOffset(camera, width, height, timeline, undefined, {
        ...panel,
        position: pin,
        alwaysReframe,
      });
      expect(x(pin, camera)).toBeCloseTo(
        side === "left" ? (panel.right + width) / 2 : panel.left / 2,
      );
      expect(pin.clone().project(camera).y).toBeCloseTo(baselineY);
      expect(camera.view?.offsetY).toBe(timeline / 2);
    }
  },
);

it.each([
  [200, -17],
  [200, height - timeline + 17],
  [-20, 200],
  [width + 20, 200],
])(
  "does not always reframe wholly offscreen glyph at (%s, %s)",
  (pinX, pinY) => {
    const camera = new PerspectiveCamera(50, width / height, 0.1, 100);
    camera.updateMatrixWorld();
    applyCameraViewOffset(camera, width, height, timeline);
    const position = new Vector3(
      (pinX / width) * 2 - 1,
      1 - (pinY / height) * 2,
      0,
    ).unproject(camera);
    const baseline = camera.projectionMatrix.clone();
    applyCameraViewOffset(camera, width, height, timeline, undefined, {
      position,
      side: "left",
      left: 12,
      right: 350,
      top: 12,
      bottom: height - timeline - 12,
      markerHalfWidth: 16,
      markerHalfHeight: 16,
      alwaysReframe: true,
    });
    expect(camera.projectionMatrix.equals(baseline)).toBe(true);
  },
);
