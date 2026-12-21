import { createEditorActions } from "@camera-path/actions";
import { createEditorStore } from "@camera-path/store";
import type { CommentSceneView } from "@camera-path/types/api";
import type { OrbitCameraPort } from "@camera-path/scene-runtime/viewport/orbit-camera-port";
import type { AnchorPlacementPort } from "@camera-path/scene-runtime/viewport/viewport-anchor-placement";
import type { CanvasSelectionPort } from "@camera-path/scene-runtime/viewport/viewport-canvas-selection";
import type { SceneEditsPort } from "@camera-path/scene-runtime/viewport/viewport-scene-edits";
import { ViewportFrameCapture } from "@camera-path/scene-runtime/viewport/viewport-frame-capture";
import { afterEach, expect, test, vi } from "vitest";
import { bindEditorWindowSession } from "./bind-editor-window-session";
import { DEFAULT_EDITOR_CAMERA } from "./default-editor-camera";
import type { EditorWindowPorts } from "./create-editor-window-session";

const target: Pick<Window, "editor"> = {};
const view: CommentSceneView = {
  version: 1,
  css_width: 640,
  css_height: 480,
  raster_width: 1280,
  raster_height: 960,
  view_matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  projection_matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  ndc_depth: "minus_one_to_one",
};

function mount(projectId = "one", store = createEditorStore()) {
  const frameCapture = new ViewportFrameCapture();
  const invalidate = vi.fn();
  const get = vi.fn(() => structuredClone(DEFAULT_EDITOR_CAMERA));
  const set = vi.fn<(pose: ReturnType<OrbitCameraPort["get"]>) => void>();
  const preparePose = vi.fn();
  const orbit: OrbitCameraPort = {
    get,
    set(pose, authorize) {
      preparePose();
      authorize();
      set(pose);
    },
  };
  const getOrbitCamera = vi.fn(() => orbit);
  const takeCameraOwnership = vi.fn();
  const submitComment = vi.fn(async (guard: () => void) => guard());
  const openCommentDraft = vi.fn<EditorWindowPorts["openCommentDraft"]>(
    (_draft, guard) => () => submitComment(guard),
  );
  const canEdit = vi.fn(() => true);
  const getEditorUserId = vi.fn<() => string | null>(() => "editor");
  const getSceneEdits = vi.fn<() => SceneEditsPort | null>(() => null);
  const getAnchorPlacement = vi.fn<() => AnchorPlacementPort | null>(
    () => null,
  );
  const activate = vi.fn();
  const clear = vi.fn();
  const hit = { kind: "clickable", id: "anchor:one" } as const;
  const getCanvasSelection = vi.fn<() => CanvasSelectionPort>(() => ({
    pick: () => hit,
    selectAt: (_point, authorize) => {
      authorize();
      activate(hit);
      return hit;
    },
    clear,
  }));
  const stop = bindEditorWindowSession(
    target,
    {
      projectId,
      requestedRenderer: "webgl",
      frameCapture,
      getError: () => undefined,
      canEdit,
      getEditorUserId,
      getSceneEdits,
      getAnchorPlacement,
      getOrbitCamera,
      getCanvasSelection,
      takeCameraOwnership,
      openCommentDraft,
    },
    store,
  );
  expect(target.editor).toBeUndefined();
  const detach = frameCapture.connect(invalidate);
  return {
    api: target.editor!,
    unmount() {
      stop();
      detach();
    },
    detach,
    frameCapture,
    invalidate,
    set,
    preparePose,
    takeCameraOwnership,
    openCommentDraft,
    canEdit,
    submitComment,
    getEditorUserId,
    getSceneEdits,
    getAnchorPlacement,
    getOrbitCamera,
    activate,
    clear,
    getCanvasSelection,
  };
}

afterEach(() => {
  delete target.editor;
  vi.useRealTimers();
});

test("comment submit rechecks the opening editor and mounted renderer at dispatch", async () => {
  const { frameCapture, getEditorUserId, submitComment } = mount();
  const readRendererError = vi.fn<() => string | undefined>();
  frameCapture.connect(vi.fn(), readRendererError);
  frameCapture.recordView(view);
  const api = target.editor!;
  const draft = api.openCommentDraft({ position: [1, 2, 3] });
  expect(submitComment).not.toHaveBeenCalled();
  await expect(draft.submit()).resolves.toBeUndefined();
  getEditorUserId.mockReturnValue("another-editor");
  await expect(draft.submit()).rejects.toThrow(/session.*no longer active/);
  getEditorUserId.mockReturnValue("editor");
  readRendererError.mockReturnValue("graphics context lost");
  await expect(draft.submit()).rejects.toThrow(/handle is no longer active/);
  expect(target.editor).not.toBe(api);
  expect(target.editor?.getStatus().state).toBe("error");
});

test("review intent retires queued frames, API calls and previously authorized comment dispatch", async () => {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const selection = { kind: "comment", id: "pin" } as const;
  const { api, frameCapture, openCommentDraft, unmount } = mount("one", store);
  const lease = actions.connectSceneReview("one", () => null);
  try {
    frameCapture.recordView(view);
    api.openCommentDraft({ position: [1, 2, 3] });
    const dispatch = openCommentDraft.mock.calls[0][1];
    const frame = api.waitForFrame();
    actions.selectMobilePoint(selection);
    const review = actions.beginSceneReview("one", "mobile", selection)!;
    expect(target.editor).toBeUndefined();
    expect(() => api.resetCamera()).toThrow(/no longer active/);
    expect(dispatch).toThrow(/no longer active/);
    actions.endSceneReview(review);
    expect(target.editor).not.toBe(api);
    expect(target.editor!.getStatus().state).toBe("ready");
    expect(dispatch).toThrow(/no longer active/);
    await expect(frame).rejects.toThrow(/no longer active/);
  } finally {
    lease.disconnect();
    unmount();
  }
});

test.each([false, true])(
  "does not dispatch a camera pose when reading its coordinates starts review (same-turn exit=%s)",
  (exitReview) => {
    const store = createEditorStore();
    const actions = createEditorActions(store);
    const { api, frameCapture, takeCameraOwnership, set, unmount } = mount(
      "one",
      store,
    );
    const lease = actions.connectSceneReview("one", () => null);
    try {
      const selection = { kind: "comment", id: "pin" } as const;
      actions.selectMobilePoint(selection);
      frameCapture.recordView(view);
      const position = [
        ...DEFAULT_EDITOR_CAMERA.position,
      ] as typeof DEFAULT_EDITOR_CAMERA.position;
      Object.defineProperty(position, 0, {
        get() {
          const review = actions.beginSceneReview("one", "mobile", selection)!;
          if (exitReview) actions.endSceneReview(review);
          return DEFAULT_EDITOR_CAMERA.position[0];
        },
      });
      expect(() =>
        api.setCamera({ ...DEFAULT_EDITOR_CAMERA, position }),
      ).toThrow(/no longer active/);
      expect(takeCameraOwnership).not.toHaveBeenCalled();
      expect(set).not.toHaveBeenCalled();
    } finally {
      lease.disconnect();
      unmount();
    }
  },
);

test("dispatches a validated camera snapshot without rereading the caller's pose", () => {
  const { api, set, unmount } = mount();
  try {
    const readNear = vi.fn(() => DEFAULT_EDITOR_CAMERA.near);
    const position = [
      ...DEFAULT_EDITOR_CAMERA.position,
    ] as typeof DEFAULT_EDITOR_CAMERA.position;
    const readX = vi.fn(() => DEFAULT_EDITOR_CAMERA.position[0]);
    Object.defineProperty(position, 0, { get: readX });
    const pose = { ...DEFAULT_EDITOR_CAMERA, position };
    Object.defineProperty(pose, "near", { get: readNear });
    api.setCamera(pose);
    expect(readNear).toHaveBeenCalledOnce();
    expect(readX).toHaveBeenCalledOnce();
    const dispatched = set.mock.calls[0][0];
    expect(dispatched).not.toBe(pose);
    expect(dispatched.position).not.toBe(position);
    expect(dispatched).toEqual(DEFAULT_EDITOR_CAMERA);
  } finally {
    unmount();
  }
});

test.each(["validation", "preparation"])(
  "camera owner replacement during %s cannot dispatch a pose",
  (phase) => {
    const {
      api,
      getOrbitCamera,
      preparePose,
      takeCameraOwnership,
      set,
      unmount,
    } = mount();
    const replacementWrite = vi.fn();
    const replacement: OrbitCameraPort = {
      get: () => DEFAULT_EDITOR_CAMERA,
      set(pose, authorize) {
        authorize();
        replacementWrite(pose);
      },
    };
    try {
      if (phase === "preparation")
        preparePose.mockImplementationOnce(() =>
          getOrbitCamera.mockReturnValue(replacement),
        );
      const pose = {
        ...DEFAULT_EDITOR_CAMERA,
        get near() {
          if (phase === "validation")
            getOrbitCamera.mockReturnValue(replacement);
          return DEFAULT_EDITOR_CAMERA.near;
        },
      };
      expect(() => api.setCamera(pose)).toThrow(
        /camera owner.*no longer active/,
      );
      if (phase === "validation") expect(preparePose).not.toHaveBeenCalled();
      expect(takeCameraOwnership).not.toHaveBeenCalled();
      expect(set).not.toHaveBeenCalled();
      expect(replacementWrite).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  },
);

test("renderer retirement during camera preparation is fenced before ownership and pose", () => {
  const { api, frameCapture, preparePose, takeCameraOwnership, set, unmount } =
    mount();
  try {
    frameCapture.recordView(view);
    preparePose.mockImplementationOnce(() => frameCapture.fail("Context lost"));
    expect(() => api.resetCamera()).toThrow(/no longer active/);
    expect(takeCameraOwnership).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  } finally {
    unmount();
  }
});

test("anchor placement requires the presented editor and its current marker owner", () => {
  const {
    api,
    frameCapture,
    canEdit,
    getEditorUserId,
    getAnchorPlacement,
    detach,
  } = mount();
  const draft = { previewHeight: vi.fn(), confirm: vi.fn(), cancel: vi.fn() };
  const begin = vi.fn<AnchorPlacementPort["begin"]>(() => draft);
  const owner = { begin };
  expect(() => api.beginAnchorPlacement("saved-pin")).toThrow(/presented/);
  frameCapture.recordView(view);
  expect(() => api.beginAnchorPlacement("saved-pin")).toThrow(/unavailable/);
  getAnchorPlacement.mockReturnValue(owner);
  canEdit.mockReturnValue(false);
  expect(() => api.beginAnchorPlacement("saved-pin")).toThrow(/editor session/);
  expect(begin).not.toHaveBeenCalled();
  canEdit.mockReturnValue(true);
  expect(api.beginAnchorPlacement("saved-pin")).toBe(draft);
  const [id, lifetime] = begin.mock.calls[0];
  expect(id).toBe("saved-pin");
  expect(() => lifetime.assertWritable()).not.toThrow();
  getEditorUserId.mockReturnValue("different-user");
  expect(() => lifetime.assertWritable()).toThrow(/session/);
  getEditorUserId.mockReturnValue("editor");
  getAnchorPlacement.mockReturnValue(null);
  expect(() => lifetime.assertWritable()).toThrow(/owner/);
  detach();
  expect(lifetime.signal.aborted).toBe(true);
  expect(() => api.beginAnchorPlacement("saved-pin")).toThrow(
    /no longer active/,
  );
});

test("scene preview authority stays bound to its mounted owner and principal", () => {
  const { api, frameCapture, canEdit, getEditorUserId, getSceneEdits, detach } =
    mount();
  const beginPlacement = vi.fn<SceneEditsPort["beginPlacement"]>();
  const beginTransform = vi.fn<SceneEditsPort["beginTransform"]>();
  const owner = { beginPlacement, beginTransform };
  getSceneEdits.mockReturnValue(owner);
  expect(() => api.beginPlacement("asset")).toThrow(/presented/);
  frameCapture.recordView(view);
  frameCapture.accept(() => {
    throw new Error("No capture requested");
  });
  canEdit.mockReturnValue(false);
  expect(() => api.beginTransform("placement")).toThrow(/editor session/);
  expect(beginTransform).not.toHaveBeenCalled();
  canEdit.mockReturnValue(true);
  api.beginPlacement("asset");
  const [asset, scope] = beginPlacement.mock.calls[0];
  expect(asset).toBe("asset");
  expect(() => scope.assertWritable()).not.toThrow();
  getEditorUserId.mockReturnValue("different-user");
  expect(() => scope.assertWritable()).toThrow(/session/);
  getEditorUserId.mockReturnValue("editor");
  getSceneEdits.mockReturnValue(null);
  expect(() => scope.assertWritable()).toThrow(/owner/);
  getSceneEdits.mockReturnValue(owner);
  detach();
  expect(scope.signal.aborted).toBe(true);
  expect(() => scope.assertWritable()).toThrow(/no longer active/);
});

test("cold capture reserves the annotation slot and copies the first usable presentation", async () => {
  vi.useFakeTimers();
  const { api, frameCapture, unmount } = mount();
  const pending = api.capture();
  const annotation = frameCapture.request(new AbortController().signal);
  await expect(annotation).rejects.toThrow();
  const invalidCopy = vi.fn();
  frameCapture.accept(invalidCopy);
  expect(invalidCopy).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(3999);
  const pixels = {
    width: 20,
    height: 10,
    toDataURL: () => "data:image/png;base64,first",
  } as HTMLCanvasElement;
  frameCapture.recordView(view);
  frameCapture.accept(() => ({ ...view, pixels }));
  await expect(pending).resolves.toMatchObject({
    sequence: 1,
    png: "data:image/png;base64,first",
  });
  unmount();
});

test("cold capture times out under one deadline without a usable frame", async () => {
  vi.useFakeTimers();
  const { api, unmount } = mount();
  const pending = expect(api.capture()).rejects.toThrow(/capture/);
  await vi.advanceTimersByTimeAsync(4000);
  await pending;
  unmount();
});

test("a same-viewport renderer reconnect revokes the old handle and installs a new one", async () => {
  const { api, frameCapture, invalidate, set, unmount, detach } = mount();
  frameCapture.recordView(view);
  const waiting = expect(api.waitForFrame()).rejects.toThrow(
    /no longer active/,
  );
  const copying = expect(api.capture()).rejects.toThrow(/no longer active/);
  detach();
  expect(target.editor).toBeUndefined();
  expect(() => api.getStatus()).toThrow(/no longer active/);
  const detachNew = frameCapture.connect(invalidate);
  const replacement = target.editor!;
  expect(replacement).not.toBe(api);
  expect(replacement.projectId).toBe(api.projectId);
  detach();
  frameCapture.recordView(view);
  await waiting;
  await copying;
  expect(() => api.resetCamera()).toThrow(/no longer active/);
  expect(set).not.toHaveBeenCalled();
  await expect(replacement.ready()).resolves.toMatchObject({
    renderer: "webgl",
  });
  detachNew();
  unmount();
});

test("waits for the actual new presentation, shares metadata without a pixel copy, and detaches public metadata", async () => {
  const { api, frameCapture, invalidate, unmount } = mount();
  expect(api.getStatus()).toMatchObject({ state: "loading", renderer: null });
  const initial = api.ready();
  expect(invalidate).toHaveBeenCalledOnce();
  frameCapture.recordView(view);
  const first = await initial;
  expect(first).toMatchObject({ renderer: "webgl", sequence: 1 });
  first.sceneView.view_matrix[0] = 123;
  expect(frameCapture.readView()?.view_matrix[0]).toBe(1);
  const firstWait = api.waitForFrame();
  const secondWait = api.waitForFrame();
  frameCapture.recordView(view);
  const copy = vi.fn();
  frameCapture.accept(copy);
  expect((await firstWait).sequence).toBe(2);
  expect((await secondWait).sequence).toBe(2);
  expect(copy).not.toHaveBeenCalled();
  unmount();
});

test("uses the exact presented metadata for PNG and rejects renderer mismatch and context loss", async () => {
  const { api, frameCapture, unmount } = mount();
  frameCapture.recordView(view);
  const captured = api.capture();
  const pixels = {
    width: 20,
    height: 10,
    toDataURL: () => "data:image/png;base64,test",
  } as HTMLCanvasElement;
  frameCapture.recordView({ ...view, css_width: 600 });
  frameCapture.accept(() => ({ ...view, pixels }));
  frameCapture.recordView(view);
  await expect(captured).resolves.toMatchObject({
    sequence: 2,
    sceneView: { css_width: 600 },
    pixelWidth: 20,
  });
  frameCapture.recordView({ ...view, ndc_depth: "zero_to_one" });
  expect(api.getStatus()).toMatchObject({ renderer: "webgpu", state: "error" });
  await expect(api.capture()).rejects.toThrow(/Expected webgl/);
  frameCapture.recordView(view);
  const pending = api.capture();
  frameCapture.fail("Device lost");
  await expect(pending).rejects.toThrow(/no longer active/);
  expect(() => api.getStatus()).toThrow(/no longer active/);
  expect(target.editor?.getStatus()).toMatchObject({
    state: "error",
    error: "Device lost",
  });
  unmount();
});

test("context loss irreversibly revokes operations without changing the renderer connection", async () => {
  const { api, frameCapture, unmount } = mount();
  frameCapture.recordView(view);
  const pendingFrame = api.waitForFrame().catch((error: unknown) => error);
  const pendingCopy = api.capture().catch((error: unknown) => error);
  frameCapture.fail("Context lost");
  const unavailable = target.editor!;
  expect(unavailable).not.toBe(api);
  expect(unavailable.getStatus()).toMatchObject({ state: "error" });
  frameCapture.fail("Context lost");
  expect(target.editor).toBe(unavailable);
  frameCapture.recordView(view);
  expect(frameCapture.readFrame()).toBeUndefined();
  frameCapture.restore();
  const fresh = target.editor!;
  expect(fresh).not.toBe(unavailable);
  expect(fresh.getStatus().state).toBe("loading");
  expect(() => api.getCamera()).toThrow(/no longer active/);
  expect(() => unavailable.getCamera()).toThrow(/no longer active/);
  const restored = fresh.ready();
  frameCapture.recordView(view);
  await expect(restored).resolves.toMatchObject({
    sequence: 2,
    renderer: "webgl",
  });
  expect(await pendingFrame).toMatchObject({
    message: expect.stringMatching(/no longer active/),
  });
  expect(await pendingCopy).toMatchObject({
    message: expect.stringMatching(/no longer active/),
  });
  unmount();
});

test("revokes all pending operations and retained methods, even after another project mounts", async () => {
  const first = mount();
  first.frameCapture.recordView(view);
  const next = first.api.waitForFrame();
  const pixels = first.api.capture();
  const staleSet = first.api.setCamera;
  first.unmount();
  const second = mount("two");
  await expect(next).rejects.toThrow(/no longer active/);
  await expect(pixels).rejects.toThrow(/no longer active/);
  expect(() => staleSet(DEFAULT_EDITOR_CAMERA)).toThrow(/no longer active/);
  expect(() => first.api.openCommentDraft({ position: [1, 2, 3] })).toThrow(
    /no longer active/,
  );
  expect(() => first.api.pick({ x: 1, y: 1 })).toThrow(/no longer active/);
  expect(() => first.api.selectAt({ x: 1, y: 1 })).toThrow(/no longer active/);
  expect(() => first.api.clearSelection()).toThrow(/no longer active/);
  expect(first.getCanvasSelection).not.toHaveBeenCalled();
  expect(target.editor?.projectId).toBe("two");
  expect(second.set).not.toHaveBeenCalled();
  second.unmount();
});

test("canvas pick is read-only and anchor activation checks the current session", () => {
  const {
    api,
    frameCapture,
    canEdit,
    activate,
    clear,
    getCanvasSelection,
    unmount,
  } = mount();
  const point = { x: 22, y: 18 };
  expect(() => api.pick(point)).toThrow(/not presented/);
  expect(getCanvasSelection).not.toHaveBeenCalled();
  frameCapture.recordView(view);
  canEdit.mockReturnValue(false);
  expect(api.pick(point)).toEqual({ kind: "clickable", id: "anchor:one" });
  expect(() => api.selectAt(point)).toThrow(/permission/);
  expect(activate).not.toHaveBeenCalled();
  api.clearSelection();
  expect(clear).toHaveBeenCalledOnce();
  canEdit.mockReturnValue(true);
  api.selectAt(point);
  expect(activate).toHaveBeenCalledOnce();
  unmount();
});

test("does not take camera ownership for invalid poses or prepare drafts without current permission", () => {
  const session = mount();
  session.frameCapture.recordView(view);
  const { api, takeCameraOwnership, set, canEdit, openCommentDraft } = session;
  expect(() => api.setCamera({ ...DEFAULT_EDITOR_CAMERA, zoom: NaN })).toThrow(
    /Invalid orbit camera/,
  );
  expect(takeCameraOwnership).not.toHaveBeenCalled();
  api.resetCamera();
  expect(takeCameraOwnership).toHaveBeenCalledOnce();
  expect(set).toHaveBeenCalledWith(DEFAULT_EDITOR_CAMERA);
  canEdit.mockReturnValue(false);
  const draft = { position: [1, 2, 3] as [number, number, number] };
  expect(() => api.openCommentDraft(draft)).toThrow(/permission/);
  expect(openCommentDraft).not.toHaveBeenCalled();
  canEdit.mockReturnValue(true);
  api.openCommentDraft(draft);
  expect(openCommentDraft).toHaveBeenCalledWith(draft, expect.any(Function));
  session.unmount();
});
