// @vitest-environment happy-dom
import { act, cleanup, render } from "@testing-library/react";
import { PerspectiveCamera, WebGPUCoordinateSystem } from "three";
import { afterEach, expect, it, vi } from "vitest";
import { SceneFrameCapture } from "./scene-frame-capture";
import { ViewportFrameCapture } from "./viewport-frame-capture";

const runtime = vi.hoisted(() => ({
  useFrame: vi.fn(),
  observeDeviceLoss: vi.fn(),
  afterRender: vi.fn(),
  invalidate: vi.fn(),
  copy: vi.fn(),
  get: vi.fn(),
  capture: undefined as ViewportFrameCapture | undefined,
}));
vi.mock("@react-three/fiber", () => ({
  useThree: (select: (state: object) => unknown) =>
    select({ ...runtime.get(), get: runtime.get }),
  useFrame: runtime.useFrame,
  addAfterEffect: vi.fn(),
}));
vi.mock("@camera-path/render-pipeline", () => ({
  observeWebGpuDeviceLoss: runtime.observeDeviceLoss,
  useOptionalRenderPipeline: () => ({
    renderer: runtime.get().gl,
    registerAfterRender: runtime.afterRender,
  }),
}));
vi.mock("./viewport-provider", () => ({
  useViewportServices: () => ({ frameCapture: runtime.capture }),
}));
vi.mock("./copy-scene-frame", () => ({ copySceneFrame: runtime.copy }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

it("does not allocate or copy WebGPU pixels outside the ordinary comment surface and serves its first composer without another draw", async () => {
  const capture = new ViewportFrameCapture();
  const canvas = document.createElement("canvas");
  const raster = document.createElement("canvas");
  document.body.appendChild(canvas);
  canvas.getBoundingClientRect = () =>
    new DOMRect(0, 0, canvas.width, canvas.height);
  const camera = new PerspectiveCamera(50, 2, 0.1, 200);
  camera.coordinateSystem = WebGPUCoordinateSystem;
  camera.position.set(1, 2, 4);
  camera.updateMatrixWorld();
  const shown = camera.matrixWorldInverse.toArray();
  runtime.capture = capture;
  runtime.afterRender.mockReturnValue(() => {});
  runtime.copy.mockReturnValue({ pixels: raster });
  runtime.get.mockReturnValue({
    gl: { domElement: canvas },
    camera,
    invalidate: runtime.invalidate,
  });
  const create = vi.spyOn(document, "createElement");
  const selection = {};
  let eligible: object | undefined;
  let surface = false;
  let notifySurface = () => {};
  const canRetainOrdinaryPhoto = () => surface;
  const observeOrdinaryPhotoSurface = (notify: () => void) => {
    notifySurface = notify;
    return () => {
      notifySurface = () => {};
    };
  };
  const readOrdinaryCommentScope = (owner?: object) =>
    eligible && owner === eligible ? () => eligible === owner : undefined;
  const frame = () =>
    act(() => {
      runtime.useFrame.mock.lastCall?.[0]();
      runtime.afterRender.mock.lastCall?.[0]();
    });
  const signal = new AbortController().signal;
  const props = {
    readOrdinaryCommentScope,
    canRetainOrdinaryPhoto,
    observeOrdinaryPhotoSurface,
  };
  const rendered = render(<SceneFrameCapture {...props} />);
  frame();
  frame();
  expect(create.mock.calls.filter(([name]) => name === "canvas")).toHaveLength(
    0,
  );
  expect(runtime.copy).not.toHaveBeenCalled();
  await expect(capture.request(signal, selection)).rejects.toThrow(
    /not ready/i,
  );

  // Arm before the user opens a composer on this surface. The first composer
  // can open and request a photo with no new renderer frame in between.
  surface = true;
  notifySurface();
  frame();
  expect(runtime.copy).toHaveBeenCalledTimes(1);
  const backing = runtime.copy.mock.lastCall?.[3]
    ?.destination as HTMLCanvasElement;
  expect(backing).toBeInstanceOf(HTMLCanvasElement);
  eligible = selection;
  camera.position.set(3, 5, 6);
  camera.updateMatrixWorld();
  await expect(capture.request(signal, selection)).resolves.toEqual({
    pixels: raster,
  });
  expect(runtime.copy).toHaveBeenLastCalledWith(
    backing,
    expect.objectContaining({ view_matrix: shown, ndc_depth: "zero_to_one" }),
    expect.anything(),
    { markerSource: canvas },
  );
  expect(runtime.invalidate).not.toHaveBeenCalled();

  eligible = {};
  await expect(capture.request(signal, selection)).rejects.toThrow(
    /not ready/i,
  );
  eligible = selection;
  surface = false;
  notifySurface();
  expect(backing.width).toBe(0);
  frame();
  await expect(capture.request(signal, selection)).rejects.toThrow(
    /not ready/i,
  );
  expect(runtime.copy).toHaveBeenCalledTimes(2);

  surface = true;
  notifySurface();
  await expect(capture.request(signal, selection)).rejects.toThrow(
    /not ready/i,
  );
  frame();
  const resizedBacking = runtime.copy.mock.lastCall?.[3]
    ?.destination as HTMLCanvasElement;
  canvas.width += 1;
  await expect(capture.request(signal, selection)).rejects.toThrow(
    /viewport changed/i,
  );
  expect(resizedBacking.width).toBe(0);
  expect(runtime.copy).toHaveBeenCalledTimes(3);

  frame();
  const retiredBacking = runtime.copy.mock.lastCall?.[3]
    ?.destination as HTMLCanvasElement;
  capture.retireSession();
  expect(retiredBacking.width).toBe(0);
  await expect(capture.request(signal, selection)).rejects.toThrow(
    /not ready/i,
  );

  frame();
  const detachedBacking = runtime.copy.mock.lastCall?.[3]
    ?.destination as HTMLCanvasElement;
  runtime.get.mockReturnValue({
    gl: { domElement: canvas },
    camera,
    invalidate: runtime.invalidate,
  });
  rendered.rerender(<SceneFrameCapture {...props} />);
  expect(detachedBacking.width).toBe(0);
  await expect(capture.request(signal, selection)).rejects.toThrow(
    /not ready/i,
  );
  rendered.unmount();
  await expect(capture.request(signal, selection)).rejects.toThrow(
    /not ready/i,
  );
  expect(runtime.copy).toHaveBeenCalledTimes(5);
});
