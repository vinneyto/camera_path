import type { CommentSceneView } from "@camera-path/types/api";
import { ViewportFrameCapture } from "@camera-path/scene-runtime/viewport/viewport-frame-capture";
import { afterEach, expect, test, vi } from "vitest";
import { createEditorWindowSession } from "./create-editor-window-session";
import { DEFAULT_EDITOR_CAMERA } from "./default-editor-camera";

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
  const frameCapture = new ViewportFrameCapture();
  const invalidate = vi.fn();
  const get = vi.fn(() => structuredClone(DEFAULT_EDITOR_CAMERA));
  const set = vi.fn();
  const takeCameraOwnership = vi.fn();
  const openCommentDraft = vi.fn();
  const canEdit = vi.fn(() => true);
  const unmount = createEditorWindowSession(target, {
    projectId,
    requestedRenderer: "webgl",
    frameCapture,
    getError: () => undefined,
    canEdit,
    getOrbitCamera: () => ({ get, set }),
    takeCameraOwnership,
    openCommentDraft,
  });
  return {
    api: target.editor!,
    unmount,
    frameCapture,
    invalidate,
    set,
    takeCameraOwnership,
    openCommentDraft,
    canEdit,
  };
}

afterEach(() => {
  delete target.editor;
});

test("waits for the actual new presentation, shares metadata without a pixel copy, and detaches public metadata", async () => {
  const { api, frameCapture, invalidate, unmount } = mount();
  expect(api.getStatus()).toMatchObject({ state: "loading", renderer: null });
  const initial = api.ready();
  const disconnect = frameCapture.connect(invalidate);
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
  disconnect();
  unmount();
});

test("uses the exact presented metadata for PNG and rejects renderer mismatch and context loss", async () => {
  const { api, frameCapture, invalidate, unmount } = mount();
  frameCapture.connect(invalidate);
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
  const pending = api.waitForFrame();
  frameCapture.fail("Device lost");
  await expect(pending).rejects.toThrow("Device lost");
  expect(api.getStatus()).toMatchObject({ state: "error", renderer: null });
  unmount();
});

test("revokes all pending operations and retained methods, even after another project mounts", async () => {
  const first = mount();
  first.frameCapture.connect(first.invalidate);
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
  expect(target.editor?.projectId).toBe("two");
  expect(second.set).not.toHaveBeenCalled();
  second.unmount();
});

test("does not take camera ownership for invalid poses or prepare drafts without current permission", () => {
  const session = mount();
  session.frameCapture.connect(session.invalidate);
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
