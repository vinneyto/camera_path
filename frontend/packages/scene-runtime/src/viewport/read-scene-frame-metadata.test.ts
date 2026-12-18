// @vitest-environment happy-dom
import { PerspectiveCamera, Vector3, WebGPUCoordinateSystem } from "three";
import { expect, it, vi } from "vitest";
import { isUsableSceneView } from "./is-usable-scene-view";
import { readSceneFrameMetadata } from "./read-scene-frame-metadata";
import { ViewportFrameCapture } from "./viewport-frame-capture";

it.each([false, true])(
  "records actual asymmetric projection and buffer without pixels (WebGPU=%s)",
  (webgpu) => {
    const canvas = document.createElement("canvas");
    canvas.width = 1800;
    canvas.height = 1000;
    canvas.getBoundingClientRect = () => new DOMRect(0, 0, 900, 500);
    const readPixels = vi.spyOn(canvas, "getContext");
    const encode = vi.spyOn(canvas, "toDataURL");
    const camera = new PerspectiveCamera(50, 900 / 500, 0.1, 200);
    if (webgpu) camera.coordinateSystem = WebGPUCoordinateSystem;
    camera.position.set(4, 3, 10);
    camera.lookAt(1, 0, 0);
    camera.updateMatrixWorld();
    camera.setViewOffset(900, 500, -123, 32, 900, 500);
    const point = new Vector3(1, 2, 3);
    const shown = point.clone().project(camera);
    const view = readSceneFrameMetadata(canvas, camera);
    expect(isUsableSceneView(view)).toBe(true);
    expect(view).toMatchObject({
      css_width: 900,
      css_height: 500,
      raster_width: 1800,
      raster_height: 1000,
      ndc_depth: webgpu ? "zero_to_one" : "minus_one_to_one",
      view_matrix: camera.matrixWorldInverse.toArray(),
      projection_matrix: camera.projectionMatrix.toArray(),
    });
    const capture = new ViewportFrameCapture();
    const invalidate = vi.fn();
    const disconnect = capture.connect(invalidate);
    capture.recordView(view);
    camera.clearViewOffset();
    camera.position.set(1, 6, 12);
    camera.updateMatrixWorld();
    expect(capture.readView()).toEqual(view);
    expect(capture.readView()?.projection_matrix).not.toEqual(
      camera.projectionMatrix.toArray(),
    );
    expect(point.clone().project(camera)).not.toEqual(shown);
    expect(readPixels).not.toHaveBeenCalled();
    expect(encode).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    disconnect();
    expect(capture.readView()).toBeUndefined();
    expect(
      isUsableSceneView({ ...view, projection_matrix: Array(16).fill(0) }),
    ).toBe(false);
    expect(isUsableSceneView({ ...view, raster_width: 8192 })).toBe(false);
  },
);
