import { createEditorActions } from "@camera-path/actions";
import { createEditorStore } from "@camera-path/store";
import type { CommentSceneView } from "@camera-path/types/api";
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

function mount(projectId = "one") {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const frameCapture = new ViewportFrameCapture();
  const invalidate = vi.fn();
  const get = vi.fn(() => structuredClone(DEFAULT_EDITOR_CAMERA));
  const set = vi.fn();
  const takeCameraOwnership = vi.fn();
  const submitComment = vi.fn(async (guard: () => void) => guard());
  const openCommentDraft = vi.fn<EditorWindowPorts["openCommentDraft"]>(
    () => submitComment,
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
  const ports: EditorWindowPorts = {
    projectId,
    requestedRenderer: "webgl",
    frameCapture,
    getError: () => undefined,
    canEdit,
    getEditorUserId,
    getSceneEdits,
    getAnchorPlacement,
    getOrbitCamera: () => ({ get, set }),
    getCanvasSelection,
    takeCameraOwnership,
    openCommentDraft,
  };
  const stop = bindEditorWindowSession(target, ports, store);
  expect(target.editor).toBeUndefined();
  const detach = frameCapture.connect(invalidate);
  return {
    api: target.editor!,
    actions,
    store,
    unmount() {
      stop();
      detach();
    },
    detach,
    frameCapture,
    invalidate,
    set,
    takeCameraOwnership,
    openCommentDraft,
    canEdit,
    submitComment,
    getEditorUserId,
    getSceneEdits,
    getAnchorPlacement,
    activate,
    clear,
    getCanvasSelection,
  };
}

afterEach(() => {
  delete target.editor;
  vi.useRealTimers();
});

test("entering history retires retained handles and pending drafts even across immediate exit", async () => {
  const mounted = mount();
  const {
    actions,
    api,
    frameCapture,
    getSceneEdits,
    set,
    store,
    submitComment,
  } = mounted;
  frameCapture.recordView(view);
  const dispatch = vi.fn();
  let release!: () => void;
  const hold = new Promise<void>((resolve) => (release = resolve));
  submitComment.mockImplementation(async (guard) => {
    await hold;
    guard();
    dispatch();
  });
  const draft = api.openCommentDraft({ position: [1, 2, 3] });
  const pending = draft.submit();
  const rejection = expect(pending).rejects.toThrow(
    /handle is no longer active/,
  );
  const beginTransform = vi.fn<SceneEditsPort["beginTransform"]>();
  getSceneEdits.mockReturnValue({ beginTransform, beginPlacement: vi.fn() });
  api.beginTransform("placement");
  const scope = beginTransform.mock.calls[0][1];
  const browserDraft = { id: "pending", text: "not yet sent" };
  const hit = { position: [1, 2, 3] as [number, number, number], normal: null };
  store.setState({
    desktopCommentDraft: {
      kind: "surface",
      browserDraft,
      hit: { ...hit, sceneObjectId: null },
    },
    mobilePointSelection: { kind: "surface", browserDraft, modelId: null, hit },
  });

  actions.showCommentScenePreview({
    owner: "history",
    etag: '"1"',
    objects: [],
  });
  expect(target.editor).toBeUndefined();
  expect(store.getState().desktopCommentDraft).toBeNull();
  expect(store.getState().mobilePointSelection).toBeNull();
  expect(scope.signal.aborted).toBe(true);
  expect(() => scope.assertWritable()).toThrow(/handle is no longer active/);
  expect(() => api.setCamera(DEFAULT_EDITOR_CAMERA)).toThrow(
    /handle is no longer active/,
  );
  actions.closeCommentScenePreview("history");
  frameCapture.recordView(view);
  expect(target.editor).not.toBe(api);
  expect(target.editor?.getStatus().state).toBe("ready");
  release();
  await rejection;
  await expect(draft.submit()).rejects.toThrow(/handle is no longer active/);
  expect(dispatch).not.toHaveBeenCalled();
  expect(set).not.toHaveBeenCalled();
  mounted.unmount();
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
  expect(openCommentDraft).toHaveBeenCalledWith(draft);
  session.unmount();
});
