import {
  readDesktopCommentSelection,
  readSelectedObjectId,
} from "@camera-path/store";
import { createEditorStore } from "@camera-path/store";
import type { LibraryAsset } from "@camera-path/types/api";
import type { DesktopCommentSelection } from "@camera-path/types/editor-state";
import { expect, it } from "vitest";
import { createEditorActions } from "./create-editor-actions";
it("isolates two projects and guards against stale pointer-out clearing another object's selection", () => {
  const first = createEditorStore(),
    second = createEditorStore();
  const actions = createEditorActions(first);
  actions.hoverObject({ id: "anchor:a" });
  actions.hoverObject({ id: "anchor:b" });
  actions.hoverObject({ id: null, ifCurrentId: "anchor:a" });
  actions.selectObject({ id: "trajectory" });
  actions.selectObject({ id: null, ifCurrentId: "anchor:b" });
  expect(first.getState().sceneInteraction).toEqual({
    additionalObjectIds: [],
    groupPath: [],
    hoveredObjectId: "anchor:b",
    selectedTarget: { kind: "object", id: "trajectory" },
    widget: "position",
  });
  expect(second.getState().sceneInteraction).toEqual({
    additionalObjectIds: [],
    groupPath: [],
    hoveredObjectId: null,
    selectedTarget: null,
    widget: "position",
  });
});
it("cancels pending placement when entering trajectory camera mode", () => {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  actions.startCloudPlacement({ id: "asset" } as LibraryAsset);
  actions.hoverObject({ id: "anchor:a" });
  actions.setCameraMode("trajectory");
  expect(store.getState().tool).toEqual({
    activeTool: null,
    pendingCloud: null,
  });
  expect(store.getState().sceneInteraction.hoveredObjectId).toBeNull();
  actions.setActiveTool(null);
  expect(store.getState().tool.pendingCloud).toBeNull();
});
it.each(["Camera View", "Play"])(
  "keeps only the desktop trajectory review pin on %s",
  (entry) => {
    const store = createEditorStore();
    const actions = createEditorActions(store);
    const route = { kind: "comment", id: "route-pin" } as const;
    const ordinary = { kind: "comment", id: "model-pin" } as const;
    store.setState({
      pendingScenePreview: {
        etag: '"7"',
        status: new Map(),
        presentation: {
          objects: [],
          trajectory: { position_segments: [{}] } as NonNullable<
            NonNullable<
              ReturnType<typeof store.getState>["pendingScenePreview"]
            >["presentation"]["trajectory"]
          >,
        },
        trajectoryOwner: {
          key: "route-proposal",
          pinIds: ["other-peer", route.id],
        },
        before: null,
        rendered: false,
      },
    });
    for (const selection of [route, ordinary]) {
      actions.selectDesktopComment(selection);
      if (entry === "Camera View") actions.setCameraMode("trajectory");
      else actions.setPlaying(true);
      expect(readDesktopCommentSelection(store.getState())).toBe(
        selection === route ? route : null,
      );
      expect(store.getState().camera.cameraMode).toBe(
        entry === "Camera View" ? "trajectory" : "orbit",
      );
      expect(store.getState().playback.playing).toBe(entry === "Play");
      actions.setCameraMode("orbit");
      actions.setPlaying(false);
    }
  },
);
it("switches widget mode independently and releases only the transform tool", () => {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  actions.selectObject({ id: "model" });
  actions.setSceneWidget("rotation");
  expect(store.getState().sceneInteraction).toEqual({
    additionalObjectIds: [],
    groupPath: [],
    hoveredObjectId: null,
    selectedTarget: { kind: "object", id: "model" },
    widget: "rotation",
  });
  actions.setActiveTool("object-transform");
  actions.finishObjectTransform();
  expect(store.getState().tool.activeTool).toBeNull();
  actions.setActiveTool("comment");
  actions.finishObjectTransform();
  expect(store.getState().tool.activeTool).toBe("comment");
});

it("adds named selections once and anchor references repeatedly without changing selection", () => {
  const store = createEditorStore();
  const other = createEditorStore();
  const actions = createEditorActions(store);
  actions.changeChatMessage("Replace");
  actions.selectObject({ id: "model", name: "Chair 01" });
  actions.selectObject({ id: "model", name: "Chair 01" });
  actions.hoverObject({ id: "anchor:a" });
  expect(store.getState().chatComposer.message).toBe("Replace @Chair 01 ");
  actions.referenceChatObject("A");
  actions.referenceChatObject("A");
  expect(readSelectedObjectId(store.getState())).toBe("model");
  expect(store.getState().chatComposer.message).toBe(
    "Replace @Chair 01 @A @A ",
  );
  actions.selectObject({ id: null, ifCurrentId: "other" });
  expect(readSelectedObjectId(store.getState())).toBe("model");
  actions.selectObject({ id: null });
  actions.selectObject({ id: "model", name: "Chair 01" });
  expect(store.getState().chatComposer.message).toBe(
    "Replace @Chair 01 @A @A @Chair 01 ",
  );
  expect(other.getState().chatComposer.message).toBe("");
});

it("shares one selected target for persisted pins and scene objects without cross-kind cleanup", () => {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  actions.selectSceneTarget({ target: { kind: "comment", id: "A" } });
  expect(store.getState().sceneInteraction.selectedTarget).toEqual({
    kind: "comment",
    id: "A",
  });
  actions.selectSceneTarget({ target: { kind: "comment", id: "B" } });
  actions.selectObject({ id: null, ifCurrentId: "B" });
  expect(store.getState().sceneInteraction.selectedTarget).toEqual({
    kind: "comment",
    id: "B",
  });
  actions.selectObject({ id: "B", name: "Model B" });
  actions.closeDeletedDesktopComment("B");
  expect(store.getState().sceneInteraction.selectedTarget).toEqual({
    kind: "object",
    id: "B",
  });
  actions.selectSceneTarget({ target: { kind: "comment", id: "A" } });
  expect(readSelectedObjectId(store.getState())).toBeNull();
  expect(store.getState().sceneInteraction.selectedTarget).toEqual({
    kind: "comment",
    id: "A",
  });
  expect(store.getState().desktopCommentDraft).toBeNull();
});

it("opens a coordinate draft without arming the pointer tool or overriding a current draft", () => {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const draft: DesktopCommentSelection = {
    kind: "surface",
    hit: { position: [1, 2, 3], normal: null, sceneObjectId: null },
  };
  actions.selectDesktopComment(draft);
  expect(store.getState().desktopCommentDraft).toBeNull();
  actions.setActiveTool("object-transform");
  actions.selectDesktopComment(draft, { fromCoordinates: true });
  expect(store.getState().tool.activeTool).toBe("object-transform");
  expect(store.getState().desktopCommentDraft).toBeNull();
  actions.setActiveTool(null);
  actions.selectDesktopComment(draft, { fromCoordinates: true });
  expect(store.getState().tool.activeTool).toBeNull();
  expect(store.getState().desktopCommentDraft).toBe(draft);
  actions.selectDesktopComment({ ...draft }, { fromCoordinates: true });
  expect(store.getState().desktopCommentDraft).toBe(draft);
  actions.closeDesktopComment(draft);
  const selected = { kind: "comment", id: "A" } as const;
  actions.selectDesktopComment(selected);
  actions.selectDesktopComment(draft, { fromCoordinates: true });
  expect(store.getState().desktopCommentDraft).toBeNull();
  expect(store.getState().sceneInteraction.selectedTarget).toEqual(selected);
});

it("does not replace an in-progress surface draft or mobile point interaction with a delayed selection", () => {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const before = actions.captureDeferredObjectSelection();
  actions.setActiveTool("comment");
  const draft: DesktopCommentSelection = {
    kind: "surface",
    hit: { position: [1, 2, 3], normal: null, sceneObjectId: null },
  };
  actions.selectDesktopComment(draft);
  before.trySelect("trajectory");
  expect(store.getState().desktopCommentDraft).toBe(draft);
  expect(store.getState().sceneInteraction.selectedTarget).toBeNull();
  actions.closeDesktopComment(draft);
  actions.setActiveTool(null);
  const mobile = { kind: "comment", id: "A" } as const;
  actions.selectMobilePoint(mobile);
  const whileEditing = actions.captureDeferredObjectSelection();
  whileEditing.trySelect("light");
  expect(store.getState().mobilePointSelection).toBe(mobile);
  expect(store.getState().sceneInteraction.selectedTarget).toBeNull();
  actions.closeMobilePoint(mobile);
  const unrelated = actions.captureDeferredObjectSelection();
  actions.hoverObject({ id: "mesh" });
  actions.changeChatMessage("typing");
  unrelated.trySelect("trajectory");
  expect(readSelectedObjectId(store.getState())).toBe("trajectory");
  const cancelled = actions.captureDeferredObjectSelection();
  cancelled.release();
  cancelled.trySelect("light");
  expect(readSelectedObjectId(store.getState())).toBe("trajectory");
});

it("uses the current canonical target when closing a saved comment, not an earlier opening of the same ID", () => {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  actions.selectSceneTarget({ target: { kind: "comment", id: "a" } });
  const original = readDesktopCommentSelection(store.getState())!;
  actions.selectSceneTarget({ target: { kind: "object", id: "mesh" } });
  actions.selectSceneTarget({ target: { kind: "comment", id: "a" } });
  const reopened = readDesktopCommentSelection(store.getState())!;
  actions.closeDesktopComment(original);
  expect(readDesktopCommentSelection(store.getState())).toBe(reopened);
  actions.closeDesktopComment(reopened);
  expect(store.getState().sceneInteraction.selectedTarget).toBeNull();
});

it("keeps desktop panel docking project-local and independent of selection", () => {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  expect(store.getState().desktopCommentPanelSide).toBe("left");
  actions.selectSceneTarget({ target: { kind: "comment", id: "a" } });
  const target = store.getState().sceneInteraction.selectedTarget;
  actions.setDesktopCommentPanelSide("right");
  expect(store.getState().desktopCommentPanelSide).toBe("right");
  expect(store.getState().sceneInteraction.selectedTarget).toBe(target);
  actions.selectObject({ id: "mesh" });
  expect(store.getState().desktopCommentPanelSide).toBe("right");
  expect(createEditorStore().getState().desktopCommentPanelSide).toBe("left");
});

it("holds mobile Camera View and look-around while a surface comment is open", () => {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  actions.setCameraMode("trajectory");
  actions.setPlaybackFrame({ elapsed: 3, pathPosition: 0.4 });
  actions.toggleTouchCameraLook();
  const entry = store.getState().touchCameraLook!.entry;
  actions.setTouchCameraLookOrigin(entry, 0);
  actions.moveTouchCameraLook(0.5, 0.25);

  const draft = {
    kind: "surface",
    modelId: "box",
    hit: {
      position: [1, 2, 3],
      normal: null,
    },
  } satisfies import("@camera-path/types/editor-state").MobilePointSelection;
  actions.selectMobilePoint(draft);
  expect(store.getState().mobilePointSelection).toBe(draft);
  actions.setPlaying(true);
  actions.setPlaybackFrame({ elapsed: 6, pathPosition: 0.8 });
  actions.moveTouchCameraLook(0.5, 0.25);
  actions.toggleTouchCameraLook();
  expect(store.getState().playback).toEqual({
    elapsed: 3,
    pathPosition: 0.4,
    playing: false,
  });
  expect(store.getState().touchCameraLook).toEqual({
    entry,
    originPitch: 0,
    yaw: 0.5,
    pitch: 0.25,
  });
  const saved = actions.completeMobileComment(draft, "saved");
  expect(saved).toBeUndefined();
  expect(store.getState().mobilePointSelection).toBeNull();
  actions.toggleTouchCameraLook();
  actions.setPlaybackFrame({ elapsed: 6, pathPosition: 0.8 });
  expect(store.getState().camera.cameraMode).toBe("trajectory");
  expect(store.getState().playback).toEqual({
    elapsed: 6,
    pathPosition: 0.8,
    playing: false,
  });
});

it("admits only an armed paused Camera View surface draft and freezes its clock until closed", () => {
  const store = createEditorStore();
  const actions = createEditorActions(store);
  const draft: DesktopCommentSelection = {
    kind: "surface",
    placementFrame: { elapsedSeconds: 2 },
    hit: { position: [1, 2, 3], normal: null, sceneObjectId: "model" },
  };
  actions.setCameraMode("trajectory");
  actions.setPlaybackFrame({ elapsed: 2, pathPosition: 0.5 });
  actions.selectDesktopComment(draft);
  expect(store.getState().desktopCommentDraft).toBeNull();
  actions.setActiveTool("comment", { commentPlacementModifier: "Control" });
  actions.selectDesktopComment({ ...draft, placementFrame: undefined });
  actions.selectDesktopComment({
    ...draft,
    placementFrame: { elapsedSeconds: 1 },
  });
  expect(store.getState().desktopCommentDraft).toBeNull();
  const placementFrame = {
    elapsedSeconds: 2,
    playback: store.getState().playback,
  };
  const admitted = { ...draft, placementFrame };
  actions.selectDesktopComment(admitted);
  expect(store.getState().desktopCommentDraft).toBeNull();
  const contact = actions.capturePausedCameraCommentContact(
    placementFrame,
    (frame) => frame === placementFrame,
  );
  expect(contact).toBeDefined();
  actions.selectDesktopComment(admitted, { contact });
  expect(store.getState().desktopCommentDraft).toBe(admitted);
  actions.closeDesktopComment(admitted);
  actions.selectDesktopComment(admitted, { contact });
  expect(store.getState().desktopCommentDraft).toBeNull();
  actions.selectDesktopComment(admitted, {
    contact: actions.capturePausedCameraCommentContact(
      placementFrame,
      (frame) => frame === placementFrame,
    ),
  });
  expect(store.getState().desktopCommentDraft).toBe(admitted);
  actions.setActiveTool(null);
  const before = store.getState().playback;
  actions.setPlaybackFrame({ elapsed: 3, pathPosition: 0.75 });
  actions.setPlaying(true);
  expect(
    actions.scrollTouchCamera(actions.getTouchScrollEpoch(), {
      elapsed: 3,
      pathPosition: 0.75,
    }),
  ).toBe(false);
  expect(store.getState().playback).toBe(before);
  expect(store.getState().camera.cameraMode).toBe("trajectory");
  actions.closeDesktopComment(admitted);
  actions.setPlaybackFrame({ elapsed: 3, pathPosition: 0.75 });
  expect(store.getState().playback.elapsed).toBe(3);
  actions.setPlaying(true);
  actions.setActiveTool("comment", { commentPlacementModifier: "Control" });
  actions.selectDesktopComment(draft);
  expect(store.getState().desktopCommentDraft).toBeNull();
});
