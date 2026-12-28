// @vitest-environment happy-dom
import { PerspectiveCamera, Vector3, WebGPUCoordinateSystem } from "three";
import { expect, it, vi } from "vitest";
import { copySceneFrame } from "./copy-scene-frame";
import { isUsableSceneView } from "./is-usable-scene-view";
import { readSceneFrameMetadata } from "./read-scene-frame-metadata";
import { ViewportFrameCapture } from "./viewport-frame-capture";

it("QUALITY: binds group contact to the mounted renderer and never revives a lost lease", () => {
  const capture = new ViewportFrameCapture();
  const canvas = document.createElement("canvas");
  canvas.getBoundingClientRect = () => new DOMRect(0, 0, 300, 150);
  const view = readSceneFrameMetadata(canvas, new PerspectiveCamera());
  let contextError: string | undefined;
  const connect = () =>
    capture.connect(
      () => {},
      () => contextError,
    );

  expect(capture.capturePresentedRenderer()).toBeUndefined();
  const disconnect = connect();
  expect(capture.capturePresentedRenderer()).toBeUndefined();
  capture.recordView(view);
  const old = capture.capturePresentedRenderer();
  expect(old?.()).toBe(true);
  capture.recordView(view);
  expect(old?.()).toBe(true); // ordinary presented frames are not replacements
  contextError = "lost before event";
  expect(old?.()).toBe(false);
  contextError = undefined;
  capture.restore();
  expect(capture.capturePresentedRenderer()).toBeUndefined();
  capture.recordView(view);
  const restored = capture.capturePresentedRenderer();
  expect(restored?.()).toBe(true);
  expect(old?.()).toBe(false);
  const detachNext = connect();
  disconnect(); // stale adapter cleanup cannot retire the new connection
  expect(restored?.()).toBe(false);
  expect(capture.capturePresentedRenderer()).toBeUndefined();
  capture.recordView(view);
  expect(capture.capturePresentedRenderer()?.()).toBe(true);
  detachNext();
  expect(capture.capturePresentedRenderer()).toBeUndefined();
});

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
    expect(isUsableSceneView({ ...view, raster_width: 8192 })).toBe(true);
    expect(isUsableSceneView({ ...view, raster_width: 0 })).toBe(false);
  },
);

it("copies the displayed photo synchronously without admitting a newer frame", async () => {
  const capture = new ViewportFrameCapture();
  const invalidate = vi.fn();
  const signal = new AbortController().signal;
  capture.connect(invalidate, undefined, undefined, () => () => true);
  await expect(capture.request(signal)).rejects.toThrow("not ready");
  const shown = {
    pixels: document.createElement("canvas"),
    view_matrix: Array.from({ length: 16 }, (_, i) => i),
    projection_matrix: Array.from({ length: 16 }, (_, i) => i + 1),
    css_width: 410,
    css_height: 550,
    ndc_depth: "minus_one_to_one" as const,
  };
  const copy = vi.fn(() => shown);
  capture.recordDisplayed(copy);
  const result = capture.request(signal);
  expect(copy).toHaveBeenCalledOnce();
  expect(capture.readPixelRequest()).toBeUndefined();
  capture.recordDisplayed(() => {
    throw new Error("must not copy a later draw");
  });
  await expect(result).resolves.toBe(shown);
  expect(invalidate).not.toHaveBeenCalled();
  capture.fail("graphics lost");
  capture.restore();
  await expect(capture.request(signal)).rejects.toThrow("not ready");
});

it.each([false, true])(
  "fits an oversized source for annotation while preserving its source framing (WebGPU=%s)",
  async (webgpu) => {
    const canvas = document.createElement("canvas");
    canvas.width = 4800;
    canvas.height = 3600;
    canvas.getBoundingClientRect = () => new DOMRect(14, 27, 2400, 1800);
    const camera = new PerspectiveCamera(50, 4 / 3, 0.1, 200);
    if (webgpu) camera.coordinateSystem = WebGPUCoordinateSystem;
    camera.position.set(1, 2, 4);
    camera.updateMatrixWorld();
    camera.setViewOffset(2400, 1800, -123, 32, 2400, 1800);
    const capture = new ViewportFrameCapture();
    const detach = capture.connect(vi.fn());
    const pending = capture.request(new AbortController().signal);
    const drawImage = vi.fn();
    const spy = vi.spyOn(HTMLCanvasElement.prototype, "getContext");
    spy.mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    try {
      const source = readSceneFrameMetadata(canvas, camera);
      capture.recordView(isUsableSceneView(source) ? source : undefined);
      capture.accept(() => copySceneFrame(canvas, source));
      const annotation = await pending;
      expect(capture.readFrame()?.sceneView).toEqual(source);
      expect(capture.readView()).toBeUndefined(); // not a legal text-only wire view
      expect(annotation).toMatchObject({
        css_width: 2400,
        css_height: 1800,
        view_matrix: source.view_matrix,
        projection_matrix: source.projection_matrix,
        ndc_depth: source.ndc_depth,
      });
      expect(annotation.pixels.width).toBe(4000);
      expect(annotation.pixels.height).toBe(3000);
      expect(drawImage).toHaveBeenCalledExactlyOnceWith(
        canvas,
        0,
        0,
        4000,
        3000,
      );
    } finally {
      spy.mockRestore();
      detach();
    }
  },
);
