// @vitest-environment happy-dom
import type { SceneSurfaceHit } from "@camera-path/scene-runtime/surface";
import { useSurfaceEvents } from "@camera-path/scene-runtime/viewport/use-surface-events";
import {
  ViewportProvider,
  useViewportServices,
} from "@camera-path/scene-runtime/viewport/viewport-provider";
import { advance, type RootState, type ThreeEvent } from "@react-three/fiber";
import { act, cleanup, fireEvent, renderHook } from "@testing-library/react";
import { PerspectiveCamera } from "three";
import { afterEach, expect, it, vi } from "vitest";
import { useDesktopCommentPlacement } from "./use-desktop-comment-placement";
import {
  createEditorActions,
  EditorActionsProvider,
} from "@camera-path/actions";
import { createEditorStore, EditorStoreProvider } from "@camera-path/store";
import type { PropsWithChildren } from "react";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
import type { CommentSceneView } from "@camera-path/types/api";

type CanvasState = Pick<RootState, "camera" | "size"> & {
  gl: Pick<RootState["gl"], "domElement">;
  events: Pick<RootState["events"], "update"> & {
    handlers: Pick<
      NonNullable<RootState["events"]["handlers"]>,
      "onPointerMove"
    >;
  };
};

const fiber = vi.hoisted(() => ({ state: null as CanvasState | null }));
vi.mock("@react-three/fiber", async (original) => ({
  ...(await original<typeof import("@react-three/fiber")>()),
  useThree: (selector: (state: CanvasState) => unknown) =>
    selector(fiber.state!),
}));
afterEach(() => {
  cleanup();
  fiber.state?.gl.domElement.remove();
});

const meshHit: SceneSurfaceHit = { position: [1, 2, 3], normal: [0, 0, 1] };
const press = {
  pointerId: 1,
  pointerType: "mouse",
  isPrimary: true,
  ctrlKey: true,
  metaKey: true,
};

function mount(enabled = true) {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  function Wrapper({ children }: PropsWithChildren) {
    return (
      <EditorStoreProvider store={store}>
        <EditorActionsProvider actions={actions}>
          <ViewportProvider>{children}</ViewportProvider>
        </EditorActionsProvider>
      </EditorStoreProvider>
    );
  }
  const canvas = document.body.appendChild(document.createElement("canvas"));
  const camera = new PerspectiveCamera(50, 2);
  const select = vi.fn();
  const size = { width: 800, height: 400, top: 0, left: 0 };
  let lastEvent: ThreeEvent<PointerEvent>;
  let replayHit: SceneSurfaceHit | null = meshHit;
  const update = vi.fn((nativeEvent: Event) => {
    const event = { nativeEvent } as ThreeEvent<PointerEvent>;
    if (replayHit)
      result.current.events.onSurfacePointerMove?.(replayHit, event);
    else result.current.sceneEvents.emit("surfacePointerOut", undefined);
  });
  fiber.state = {
    camera,
    gl: { domElement: canvas },
    size,
    events: {
      handlers: { onPointerMove: update },
      update: () => update(lastEvent.nativeEvent),
    },
  };
  const { result, rerender } = renderHook(
    ({ armed }) => ({
      preview: useDesktopCommentPlacement(armed, select),
      events: useSurfaceEvents(),
      sceneEvents: useViewportServices().events,
      capture: useViewportServices().frameCapture,
    }),
    { initialProps: { armed: enabled }, wrapper: Wrapper },
  );
  function surface(
    type: "pointermove" | "pointerdown" | "pointerup",
    hit: SceneSurfaceHit,
    props: PointerEventInit = {},
  ) {
    const name = {
      pointermove: "onSurfacePointerMove",
      pointerdown: "onSurfacePointerDown",
      pointerup: "onSurfacePointerUp",
    } as const;
    canvas.addEventListener(
      type,
      (nativeEvent) => {
        lastEvent = { nativeEvent } as ThreeEvent<PointerEvent>;
        result.current.events[name[type]]?.(hit, lastEvent);
      },
      { once: true },
    );
    fireEvent(
      canvas,
      new PointerEvent(type, { ...press, bubbles: true, ...props }),
    );
  }
  return {
    result,
    actions,
    store,
    camera,
    canvas,
    surface,
    select,
    update,
    enable: (armed: boolean) => rerender({ armed }),
    setReplayHit: (hit: SceneSurfaceHit | null) => {
      replayHit = hit;
    },
    wheel: () => {
      canvas.addEventListener(
        "wheel",
        (nativeEvent) => {
          // R3F's events.update() reuses its last event, which may now be a WheelEvent.
          lastEvent = { nativeEvent } as unknown as ThreeEvent<PointerEvent>;
        },
        { once: true },
      );
      fireEvent.wheel(canvas, { deltaY: 10 });
    },
    frame: () => act(() => advance(performance.now())),
  };
}

it("places a depth-only Gaussian hit without previewing a guessed normal", () => {
  const { result, select, surface } = mount();
  const depthOnly = {
    ...meshHit,
    sceneObjectId: "down-instance",
    normal: [0, 1, 0] as SceneSurfaceHit["normal"],
    resolveSurfaceNormal: vi.fn(() => null),
  };
  surface("pointermove", depthOnly);
  expect(result.current.preview).toBeNull();
  depthOnly.resolveSurfaceNormal.mockClear();
  surface("pointerdown", depthOnly, { buttons: 1 });
  const downSamples = depthOnly.resolveSurfaceNormal.mock.calls.length;
  const releasePosition: SceneSurfaceHit["position"] = [2, 3, 4];
  surface("pointerup", {
    ...depthOnly,
    position: releasePosition,
    sceneObjectId: "release-instance",
  });
  expect(select).toHaveBeenCalledExactlyOnceWith({
    kind: "surface",
    hit: {
      position: releasePosition,
      normal: null,
      sceneObjectId: "release-instance",
    },
  });
  expect(downSamples).toBe(0);
  expect(depthOnly.resolveSurfaceNormal).toHaveBeenCalledTimes(1);
});

it("keeps a valid hit with no attributable object as an unassociated draft", () => {
  const { select, surface } = mount();
  surface("pointerdown", meshHit, { buttons: 1 });
  surface("pointerup", meshHit);
  expect(select).toHaveBeenCalledExactlyOnceWith({
    kind: "surface",
    hit: { ...meshHit, sceneObjectId: null },
  });
});

it("keeps group hover in displayed space and commits the same owner's assembled release point", () => {
  const { result, select, surface } = mount();
  const oldContact = vi.fn(() => true);
  const newContact = vi.fn(() => true);
  const down: SceneSurfaceHit = {
    ...meshHit,
    sceneObjectId: "saved-placement",
    groupCommentPlacement: {
      assembledPosition: [0, 0, 3],
      isCurrent: oldContact,
    },
  };
  const up: SceneSurfaceHit = {
    ...down,
    position: [1, 2, 4],
    groupCommentPlacement: {
      assembledPosition: [0, 0, 4],
      isCurrent: newContact,
    },
  };
  surface("pointermove", down);
  expect(result.current.preview?.position).toEqual(down.position);
  surface("pointerdown", down, { buttons: 1 });
  surface("pointerup", { ...up, sceneObjectId: "other-instance" });
  expect(select).not.toHaveBeenCalled();

  surface("pointerdown", down, { buttons: 1 });
  oldContact.mockReturnValue(false);
  surface("pointerup", up);
  expect(select).not.toHaveBeenCalled();

  oldContact.mockReturnValue(true);
  surface("pointerdown", down, { buttons: 1 });
  surface("pointerup", up);
  expect(select).toHaveBeenCalledExactlyOnceWith({
    kind: "surface",
    placementCurrent: newContact,
    hit: {
      sceneObjectId: "saved-placement",
      position: [0, 0, 4],
      normal: down.normal,
    },
  });
});

it("uses the estimated surface normal rather than the depth ray for the preview", () => {
  const { result, surface } = mount();
  surface("pointermove", {
    ...meshHit,
    normal: [0, 1, 0],
    resolveSurfaceNormal: () => meshHit.normal,
  });
  expect(result.current.preview).toEqual(meshHit);
});

it("replays a stationary hover on camera pose, zoom and view-offset changes only", () => {
  const { camera, frame, result, surface, update, setReplayHit, wheel } =
    mount();
  const resolveSurfaceNormal = vi.fn(() => meshHit.normal);
  surface("pointermove", { ...meshHit, resolveSurfaceNormal });
  frame();
  expect(update).not.toHaveBeenCalled();

  const shifted = {
    ...meshHit,
    position: [4, 5, 6] as SceneSurfaceHit["position"],
    resolveSurfaceNormal,
  };
  setReplayHit(shifted);
  camera.position.x = 2;
  camera.updateMatrixWorld();
  frame();
  expect(result.current.preview?.position).toEqual(shifted.position);
  expect(update).toHaveBeenCalledTimes(1);
  wheel();
  camera.zoom = 2;
  camera.updateProjectionMatrix();
  frame();
  expect(result.current.preview?.position).toEqual(shifted.position);
  camera.setViewOffset(800, 400, 50, 0, 800, 400);
  frame();
  frame();
  frame();
  expect(update).toHaveBeenCalledTimes(3);
  expect(resolveSurfaceNormal).toHaveBeenCalledTimes(4);

  setReplayHit(null);
  camera.clearViewOffset();
  frame();
  expect(result.current.preview).toBeNull();
});

it("re-arms stationary hover without requiring stale modifier flags", () => {
  const { result, surface, enable, frame, update } = mount(false);
  surface("pointermove", meshHit, { ctrlKey: false, metaKey: false });
  frame();
  expect(update).not.toHaveBeenCalled();
  enable(true);
  frame();
  expect(result.current.preview).toEqual(meshHit);
});

it("does not raycast twice for a physical pointer move that missed all surfaces", () => {
  const { canvas, frame, result, update, setReplayHit } = mount();
  setReplayHit(null);
  fireEvent.pointerMove(canvas, press);
  frame();
  expect(result.current.preview).toBeNull();
  expect(update).not.toHaveBeenCalled();
});

it("does not refresh or sample while dragging or off the scene", () => {
  const { camera, canvas, frame, result, surface, update } = mount();
  surface("pointermove", meshHit);
  surface("pointermove", meshHit, { buttons: 1 });
  camera.zoom = 2;
  camera.updateProjectionMatrix();
  frame();
  expect(update).not.toHaveBeenCalled();
  expect(result.current.preview).toBeNull();

  surface("pointermove", meshHit);
  fireEvent.pointerLeave(canvas, press);
  camera.zoom = 3;
  camera.updateProjectionMatrix();
  frame();
  expect(update).not.toHaveBeenCalled();
  expect(result.current.preview).toBeNull();
});

it("admits Camera View taps only from one presented view and one clock contact", () => {
  const { actions, canvas, result, select, store, surface } = mount();
  const capture = result.current.capture;
  const view: CommentSceneView = {
    version: 1,
    raster_width: 800,
    raster_height: 400,
    css_width: 800,
    css_height: 400,
    view_matrix: Array(16).fill(0),
    projection_matrix: Array(16).fill(0),
    ndc_depth: "minus_one_to_one" as const,
  };
  let rayView = view;
  const disconnect = capture.connect(
    () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    canvas,
    () => rayView,
  );
  const trajectory = {
    project_id: "project",
    revision: 5,
  } as CompiledTrajectory;
  const sourceEpoch = {};
  function draw(view: CommentSceneView, elapsed: number) {
    rayView = view;
    const playback = store.getState().playback;
    capture.recordView(
      view,
      elapsed,
      undefined,
      { playback },
      {
        trajectory,
        playback,
        sourceEpoch,
        isCurrent: () => store.getState().playback === playback,
      },
    );
  }
  const hit = { ...meshHit, sceneObjectId: "model", placementRevision: 5 };
  act(() => {
    actions.setCameraMode("trajectory");
    actions.setPlaybackFrame({ elapsed: 2, pathPosition: 0.5 });
    draw(view, 1); // pointer arrives before the seek is drawn
  });
  surface("pointerdown", hit, { buttons: 1 });
  draw(view, 2);
  surface("pointerup", hit);
  expect(select).not.toHaveBeenCalled();
  surface("pointerdown", hit, { buttons: 1 });
  draw({ ...view, view_matrix: Array(16).fill(1) }, 2);
  surface("pointerup", hit);
  expect(select).not.toHaveBeenCalled();
  draw(view, 2);
  surface("pointerdown", hit, { buttons: 1 });
  act(() => actions.setPlaybackFrame({ elapsed: 3, pathPosition: 0.75 }));
  act(() => actions.setPlaybackFrame({ elapsed: 2, pathPosition: 0.5 }));
  draw(view, 2);
  surface("pointerup", hit);
  expect(select).not.toHaveBeenCalled();
  surface("pointerdown", hit, { buttons: 1 });
  rayView = { ...view, css_width: 900 }; // ray lens changed without a draw
  surface("pointerup", hit);
  expect(select).not.toHaveBeenCalled();
  draw(view, 2);
  surface("pointerdown", hit, { buttons: 1 });
  draw(view, 2); // equivalent redraw is safe
  surface("pointerup", hit);
  expect(select).toHaveBeenCalledTimes(1);
  expect(select.mock.calls[0]![0]).toMatchObject({ placementRevision: 5 });
  disconnect();
});
