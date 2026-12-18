import { expect, it } from "vitest";
import {
  Matrix4,
  PerspectiveCamera,
  Vector3,
  WebGPUCoordinateSystem,
} from "three";
import { applyViewerCamera } from "./apply-viewer-camera";
import { validateViewerCamera } from "./validate-viewer-camera";
import { validateViewerViewport } from "./validate-viewer-viewport";

it("replays off-axis WebGPU camera in WebGL without changing screen coordinates", () => {
  const saved = new PerspectiveCamera(38, 1.4, 0.1, 200);
  saved.coordinateSystem = WebGPUCoordinateSystem;
  saved.setViewOffset(800, 600, 97, 45, 600, 400);
  saved.position.set(1, 2, 6);
  saved.lookAt(0, 0, 0);
  saved.updateMatrixWorld(true);
  const target = new PerspectiveCamera();
  const view = saved.matrixWorldInverse.toArray();
  const camera = validateViewerCamera({
    projection: saved.projectionMatrix.toArray(),
    view,
    ndcDepth: "zero_to_one",
  });
  applyViewerCamera(target, camera);
  target.updateMatrixWorld(true);
  const point = new Vector3(0.1, 0.4, 0.3);
  const a = point.clone().project(saved);
  const b = point.clone().project(target);
  expect(b.x).toBeCloseTo(a.x, 10);
  expect(b.y).toBeCloseTo(a.y, 10);
  expect(b.z).toBeCloseTo(2 * a.z - 1, 10);
  target.matrixWorldInverse.elements.forEach((value, i) =>
    expect(value).toBeCloseTo(view[i], 10),
  );
});

it("rejects malformed, singular or non-finite camera and oversized viewport", () => {
  const identity = new Matrix4().toArray();
  expect(() =>
    validateViewerCamera({
      projection: identity,
      view: Array(16).fill(0),
      ndcDepth: "minus_one_to_one",
    }),
  ).toThrow("Invalid camera");
  expect(() =>
    validateViewerCamera({
      projection: [Infinity, ...identity.slice(1)],
      view: identity,
      ndcDepth: "minus_one_to_one",
    }),
  ).toThrow("Invalid camera");
  expect(() =>
    validateViewerViewport({
      cssWidth: 100,
      cssHeight: 100,
      rasterWidth: 4096,
      rasterHeight: 4096,
    }),
  ).toThrow("Invalid viewport");
  expect(() =>
    validateViewerViewport({
      cssWidth: 100,
      cssHeight: 100,
      rasterWidth: 1.5,
      rasterHeight: 100,
    }),
  ).toThrow("Invalid viewport");
});
