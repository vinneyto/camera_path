// @vitest-environment happy-dom
import { act, cleanup, render } from "@testing-library/react";
import { Group, PerspectiveCamera, Scene, WebGPUCoordinateSystem } from "three";
import { afterEach, expect, it, vi } from "vitest";
import { readViewportPickPresentation } from "@camera-path/render-pipeline";
import type { ScenePresentation } from "@camera-path/store/editor-store";
import { SceneFrameCapture } from "./scene-frame-capture";
import { ViewportFrameCapture } from "./viewport-frame-capture";
import {
  ViewportTimelineFrame,
  type ViewportTimelineSource,
} from "./viewport-timeline-frame";
import { viewportTimelinePlacements } from "./viewport-timeline-placements";

const runtime = vi.hoisted(() => ({
  useFrame: vi.fn(),
  observeDeviceLoss: vi.fn(),
  afterRender: vi.fn(),
  frameRenderer: vi.fn(),
  invalidate: vi.fn(),
  copy: vi.fn(),
  get: vi.fn(),
  webgl: false,
  capture: undefined as ViewportFrameCapture | undefined,
}));
vi.mock("@react-three/fiber", () => ({
  useThree: (select: (state: object) => unknown) =>
    select({ ...runtime.get(), get: runtime.get }),
  useFrame: runtime.useFrame,
  addAfterEffect: runtime.afterRender,
}));
vi.mock("@camera-path/render-pipeline", async (load) => ({
  ...(await load<typeof import("@camera-path/render-pipeline")>()),
  observeWebGpuDeviceLoss: runtime.observeDeviceLoss,
  useOptionalRenderPipeline: () =>
    runtime.webgl
      ? undefined
      : {
          renderer: runtime.get().gl,
          registerAfterRender: runtime.afterRender,
          registerFrameRenderer: runtime.frameRenderer,
        },
}));
vi.mock("./viewport-provider", () => ({
  useViewportServices: () => ({ frameCapture: runtime.capture }),
}));
vi.mock("./copy-scene-frame", () => ({ copySceneFrame: runtime.copy }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.restoreAllMocks();
  runtime.webgl = false;
  document.body.replaceChildren();
});

it("keeps Screenshot on the admitted timed After raster without a visibility track and never revives it after context loss", () => {
  const capture = new ViewportFrameCapture();
  runtime.capture = capture;
  runtime.webgl = true;
  runtime.afterRender.mockReturnValue(() => {});
  const canvas = document.body.appendChild(document.createElement("canvas"));
  canvas.getBoundingClientRect = () =>
    new DOMRect(0, 0, canvas.width, canvas.height);
  const camera = new PerspectiveCamera();
  const state = {
    scene: new Scene(),
    camera,
    invalidate: runtime.invalidate,
    gl: {
      domElement: canvas,
      getContext: () => ({
        isContextLost: () => false,
        getContextAttributes: () => ({ preserveDrawingBuffer: true }),
      }),
    },
  };
  runtime.get.mockReturnValue(state);
  const after: ScenePresentation = { objects: [] };
  let selected = after;
  const selection = {};
  const firstSample = { elapsed: 2, pathPosition: 0.25, playing: true };
  let playback = firstSample;
  let playbackEpoch = 5;
  const photo = { pixels: document.createElement("canvas") };
  runtime.copy.mockReturnValue(photo);
  const sceneCapture = (captureOnly = false) => (
    <SceneFrameCapture
      after={after}
      captureOnly={captureOnly}
      readCommentElapsed={() => playback.elapsed}
      readCommentPlayback={() => ({ playback, playbackEpoch })}
      retainComparisonPlacementPhoto={() => true}
      readOrdinaryCommentScope={() => false}
      canCopyAdmittedComparison={(side) => side === selected}
      readCommentScope={() => ({
        presentation: selected,
        isCurrent: () => true,
        subscribe: () => () => {},
      })}
    />
  );
  const mount = render(sceneCapture());
  function draw(x: number, afterSubmit?: () => void) {
    camera.position.x = x;
    camera.updateMatrixWorld();
    act(() => {
      runtime.useFrame.mock.lastCall![0](state);
      afterSubmit?.();
      runtime.afterRender.mock.lastCall![0]();
    });
  }
  draw(5, () => {
    playback = { elapsed: 3, pathPosition: 0.6, playing: true };
    playbackEpoch++;
  });
  const contact = capture.createCommentPlacementFrame()!;
  capture.retainCommentPlacement(contact, true);
  draw(8);
  expect(contact.elapsedSeconds).toBe(2);
  expect(contact.playback).toBe(firstSample);
  expect(contact.playbackEpoch).toBe(5);
  expect(contact.sceneView?.view_matrix[12]).toBe(-5);
  expect(runtime.copy).toHaveBeenCalledOnce();
  expect(capture.readCommentPlacementPhoto(contact, selection)).toBe(photo);
  selected = { objects: [] };
  expect(() => capture.readCommentPlacementPhoto(contact, selection)).toThrow(
    /unavailable/,
  );
  selected = after;
  act(() => {
    canvas.dispatchEvent(new Event("webglcontextlost", { cancelable: true }));
    canvas.dispatchEvent(new Event("webglcontextrestored"));
  });
  const restored = { pixels: document.createElement("canvas") };
  runtime.copy.mockReturnValue(restored);
  draw(8);
  expect(capture.ownsCommentPlacementRenderer(contact)).toBe(false);
  expect(() => capture.readCommentPlacementPhoto(contact, selection)).toThrow(
    /unavailable/,
  );
  const freshContact = capture.createCommentPlacementFrame()!;
  expect(capture.ownsCommentPlacementRenderer(freshContact)).toBe(true);
  capture.retainCommentPlacement(freshContact, true);
  expect(capture.readCommentPlacementPhoto(freshContact, selection)).toBe(
    restored,
  );
  mount.rerender(sceneCapture(true));
  draw(9);
  expect(capture.createCommentPlacementFrame()?.playbackEpoch).toBeUndefined();
  mount.rerender(sceneCapture());
  draw(8);
  expect(capture.createCommentPlacementFrame()?.playbackEpoch).toBe(6);
});

it.each(["guarded successor", "ordinary exit", "ordinary source-off"])(
  "keeps Spark review and Apply authority distinct from pixels during %s",
  async (kind) => {
    const guarded = kind === "guarded successor";
    const active = kind !== "ordinary source-off";
    const capture = new ViewportFrameCapture();
    runtime.capture = capture;
    runtime.webgl = true;
    runtime.afterRender.mockReturnValue(() => {});
    const canvas = document.body.appendChild(document.createElement("canvas"));
    canvas.getBoundingClientRect = () =>
      new DOMRect(0, 0, canvas.width, canvas.height);
    const scene = new Scene();
    const camera = new PerspectiveCamera(50, 2, 0.1, 200);
    const group = new Group();
    viewportTimelinePlacements.set(group, "group");
    scene.add(group);
    const raster = document.createElement("canvas");
    runtime.copy.mockReturnValue({ pixels: raster });
    const ready = vi.fn(() => true);
    const reduced = vi.fn((draw: () => void) => draw());
    const owner = new ViewportTimelineFrame(scene, {
      container: null,
      beginViewportVisibility: () => ({
        ready,
        draw: (render) => render(),
        drawWithoutGaussians: reduced,
        dispose: vi.fn(),
      }),
      createCloud: () => {
        throw new Error("no clouds in CPU fixture");
      },
      createHighlightVolume: () => {
        throw new Error("no selection in CPU fixture");
      },
      invalidate: vi.fn(),
      dispose: vi.fn(),
    });
    const nativeDraw = vi.fn();
    const state = {
      scene,
      camera,
      invalidate: runtime.invalidate,
      gl: {
        domElement: canvas,
        getContext: () => ({
          isContextLost: () => false,
          getContextAttributes: () => ({ preserveDrawingBuffer: true }),
        }),
        getRenderTarget: () => null,
        render: nativeDraw,
      },
    };
    runtime.get.mockReturnValue(state);
    const source = {
      revision: 7,
      objects: [{ id: "group", group: true, parent_id: null, visible: true }],
      tracks: [
        {
          property: "visible",
          enabled: true,
          target: { kind: "group", id: "group" },
          keys: [{ id: "hide", time_seconds: 1, value: false }],
        },
      ],
    } as const;
    const held: ScenePresentation = { objects: [] };
    const successor: ScenePresentation = { objects: [] };
    const review = vi.fn();
    const acknowledge = vi.fn();
    const reportReduced = vi.fn();
    const selection = {};
    let comparison = true;
    let owns = true;
    const settings = {
      readOrdinaryCommentScope: () =>
        comparison ? (false as const) : () => true,
      readCommentScope: () => ({
        presentation: held,
        isCurrent: () => true,
        subscribe: () => () => {},
      }),
      canRetainOrdinaryPhoto: () => true,
      canCopyAdmittedComparison: () => true,
      onReviewFrame: review,
      onHandoffFrame: acknowledge,
      onReducedFrame: reportReduced,
    };
    const timeline = {
      owner,
      source,
      canSubmit: () => true,
      readElapsedSeconds: () => 1,
      report: vi.fn(),
    };
    const renderFrame = () =>
      act(() => {
        const [frame, priority] = runtime.useFrame.mock.lastCall!;
        frame(state);
        if (!priority) nativeDraw();
        runtime.afterRender.mock.lastCall?.[0]();
      });
    const mount = render(
      <SceneFrameCapture
        {...settings}
        after={held}
        timeline={active ? timeline : undefined}
      />,
    );
    renderFrame();
    expect(review).toHaveBeenCalledOnce();
    expect(review.mock.lastCall?.[3]).toEqual(
      active ? new Map([["group", false]]) : undefined,
    );
    const initial = capture.readFrame()!;
    if (active) {
      expect(ready).toHaveBeenCalledOnce();
      await expect(
        capture.request(new AbortController().signal, selection),
      ).resolves.toEqual({ pixels: raster });
    }
    review.mockClear();
    nativeDraw.mockClear();
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    ready.mockReturnValue(false);
    mount.rerender(
      <SceneFrameCapture
        {...settings}
        timeline={active ? { ...timeline, source: undefined } : undefined}
        after={guarded ? successor : held}
        readyHandoff={successor}
        canSubmitSuccessor={guarded ? () => owns : undefined}
      />,
    );
    renderFrame();
    now.mockReturnValue(4001);
    if (active) {
      expect(nativeDraw).not.toHaveBeenCalled();
      renderFrame();
      expect(acknowledge).not.toHaveBeenCalled();
      expect(review).not.toHaveBeenCalled();
      expect(capture.readFrame()?.sequence).toBe(initial.sequence);
      if (guarded) {
        expect(reduced).not.toHaveBeenCalled();
        expect(nativeDraw).not.toHaveBeenCalled();
        expect(reportReduced).not.toHaveBeenCalled();
      } else {
        expect(reduced).toHaveBeenCalledOnce();
        expect(nativeDraw).toHaveBeenCalledOnce();
        expect(reportReduced).toHaveBeenCalledExactlyOnceWith(held);
        expect(readViewportPickPresentation(scene)?.isCurrent()).toBe(false);
        await expect(
          capture.request(new AbortController().signal, selection),
        ).rejects.toThrow(/not admitted/);
        comparison = false;
        await expect(
          capture.request(new AbortController().signal, selection),
        ).resolves.toEqual({ pixels: raster });
        expect(nativeDraw).toHaveBeenCalledOnce();
      }
      ready.mockReturnValue(true);
      if (guarded) {
        owns = false;
        renderFrame();
        expect(nativeDraw).not.toHaveBeenCalled();
        expect(acknowledge).not.toHaveBeenCalled();
        owns = true;
        nativeDraw.mockImplementationOnce(() => {
          owns = false;
        });
        renderFrame();
        expect(nativeDraw).toHaveBeenCalledOnce();
        expect(acknowledge).not.toHaveBeenCalled();
        expect(capture.readFrame()?.sequence).toBe(initial.sequence);
        owns = true;
      }
      renderFrame();
    } else {
      expect(nativeDraw).toHaveBeenCalledOnce();
    }
    expect(acknowledge).toHaveBeenCalledExactlyOnceWith(successor, guarded);
    expect(capture.readFrame()?.sequence).toBe(initial.sequence + 1);
  },
);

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

it("retains a settled WebGPU After frame and rejects a held frame", async () => {
  const capture = new ViewportFrameCapture();
  runtime.capture = capture;
  const canvas = document.body.appendChild(document.createElement("canvas"));
  canvas.getBoundingClientRect = () =>
    new DOMRect(0, 0, canvas.width, canvas.height);
  const camera = new PerspectiveCamera(50, 2, 0.1, 200);
  camera.coordinateSystem = WebGPUCoordinateSystem;
  const scene = new Scene();
  const mesh = new Group();
  scene.add(mesh);
  viewportTimelinePlacements.set(mesh, "mesh");
  const ready = vi.fn(() => true);
  const owner = new ViewportTimelineFrame(scene, {
    container: null,
    beginViewportVisibility: () => ({
      ready,
      draw: (draw) => draw(),
      dispose: vi.fn(),
    }),
    createCloud: () => {
      throw new Error("No cloud in this test");
    },
    createHighlightVolume: () => {
      throw new Error("No highlight in this test");
    },
    dispose: vi.fn(),
    invalidate: vi.fn(),
  });
  const state = {
    gl: { domElement: canvas, getRenderTarget: () => null },
    camera,
    scene,
  };
  runtime.get.mockReturnValue(state);
  runtime.afterRender.mockReturnValue(() => {});
  runtime.frameRenderer.mockReturnValue(() => {});
  const raster = document.createElement("canvas");
  runtime.copy.mockReturnValue({ pixels: raster });
  const after: ScenePresentation = { objects: [] };
  const source: ViewportTimelineSource = {
    revision: 7,
    objects: [{ id: "mesh", parent_id: null, visible: true }],
    tracks: [],
    dropTracks: [
      {
        kind: "drop_in",
        target: { kind: "placement", id: "mesh" },
        direction: [1, 0, 0],
        distance_metres: 4,
        start_seconds: 0,
        duration_seconds: 4,
      },
    ],
  };
  let elapsed = 1;
  let frameCurrent = true;
  render(
    <SceneFrameCapture
      after={after}
      timeline={{
        source,
        owner,
        canSubmit: () => true,
        readElapsedSeconds: () => elapsed,
        capturePickAuthority: () => {
          const seconds = elapsed;
          return () => frameCurrent && seconds === elapsed;
        },
        report: vi.fn(),
      }}
      readCommentScope={() => ({
        presentation: after,
        isCurrent: () => true,
        subscribe: () => () => {},
      })}
      canCopyAdmittedComparison={(side) => side === after}
    />,
  );
  const frame = () =>
    act(() => {
      runtime.useFrame.mock.lastCall?.[0](state);
      runtime.frameRenderer.mock.lastCall?.[0](() => {});
      runtime.afterRender.mock.lastCall?.[0]();
    });
  frame();
  const backing = runtime.copy.mock.lastCall?.[3]?.destination;
  expect(backing).toBeInstanceOf(HTMLCanvasElement);
  const signal = new AbortController().signal;
  await expect(capture.request(signal, {})).resolves.toEqual({
    pixels: raster,
  });
  expect(runtime.copy).toHaveBeenLastCalledWith(
    backing,
    expect.anything(),
    expect.anything(),
    { markerSource: canvas },
  );
  ready.mockReturnValue(false);
  frameCurrent = false;
  elapsed = 2;
  frame();
  await expect(capture.request(signal, {})).rejects.toThrow(
    /not admitted|no longer readable/i,
  );
  expect(runtime.copy).toHaveBeenCalledTimes(2);
});
