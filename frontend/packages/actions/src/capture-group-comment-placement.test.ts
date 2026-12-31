import {
  createEditorStore,
  type PendingScenePreview,
} from "@camera-path/store/editor-store";
import { expect, it } from "vitest";
import { createCaptureGroupCommentPlacement } from "./capture-group-comment-placement";

const preview = {
  etag: '"2"',
  presentation: { objects: [] },
  before: null,
  status: new Map(),
  rendered: false,
} satisfies PendingScenePreview;

it("binds a group contact to the rendered scene and proposal, not to the temporary comment modifier", () => {
  const store = createEditorStore();
  const captureGroupCommentPlacement =
    createCaptureGroupCommentPlacement(store);
  const path = ["group", "nested"];
  let revision = 2;
  store.setState((state) => ({
    sceneInteraction: { ...state.sceneInteraction, groupPath: path },
    pendingScenePreview: preview,
    tool: { activeTool: "comment", pendingCloud: null },
  }));
  const capture = () =>
    captureGroupCommentPlacement(
      path,
      preview.presentation,
      [],
      () => revision === 2,
      () => true,
    );
  expect(
    captureGroupCommentPlacement(
      path,
      undefined,
      [],
      () => true,
      () => true,
    ),
  ).toBeUndefined();
  const current = capture()!;
  store.setState({ tool: { activeTool: null, pendingCloud: null } });
  store.setState({ pendingScenePreview: { ...preview, rendered: true } });
  expect(current()).toBe(true);
  revision++;
  expect(current()).toBe(false);
});

it("irreversibly retires a selected group draft on a proposal or group round trip", () => {
  const store = createEditorStore();
  const captureGroupCommentPlacement =
    createCaptureGroupCommentPlacement(store);
  const path = ["group"];
  store.setState((state) => ({
    sceneInteraction: { ...state.sceneInteraction, groupPath: path },
  }));
  const capture = () =>
    captureGroupCommentPlacement(
      path,
      undefined,
      [],
      () => true,
      () => true,
    )!;
  const first = capture();
  store.setState({ pendingScenePreview: preview });
  store.setState({ pendingScenePreview: null });
  expect(first()).toBe(false);
  const second = capture();
  const interaction = store.getState().sceneInteraction;
  store.setState({ sceneInteraction: { ...interaction, groupPath: [] } });
  store.setState({ sceneInteraction: interaction });
  expect(second()).toBe(false);
});

it("admits a paused desktop Camera View group contact and retains it on modifier release", () => {
  const store = createEditorStore();
  const capture = createCaptureGroupCommentPlacement(store);
  const path = ["group"];
  store.setState((state) => ({
    sceneInteraction: { ...state.sceneInteraction, groupPath: path },
    camera: { cameraMode: "trajectory" },
    tool: {
      activeTool: "comment",
      pendingCloud: null,
      commentPlacementModifier: "Control",
    },
  }));
  const contact = capture(
    path,
    undefined,
    [],
    () => true,
    () => true,
  );
  expect(contact?.()).toBe(true);
  store.setState({ tool: { activeTool: null, pendingCloud: null } });
  expect(contact?.()).toBe(true);
  expect(
    capture(
      path,
      undefined,
      [],
      () => true,
      () => true,
    ),
  ).toBeUndefined();
  store.setState((state) => ({
    playback: { ...state.playback, playing: true },
  }));
  expect(contact?.()).toBe(false);
});
