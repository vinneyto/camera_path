import type {
  CameraMode,
  DesktopCommentSelection,
  DesktopCommentPanelSide,
  MobilePointSelection,
  PlaybackState,
  ToolState,
  SceneWidgetMode,
  SceneSelectionTarget,
} from "@camera-path/types/editor-state";
import { createStore, type StoreApi } from "zustand/vanilla";
import type { SceneObject } from "@camera-path/types/api";

export interface CommentScenePreview {
  restoring?: boolean;
  owner: string;
  etag: string;
  objects: SceneObject[];
}

export interface EditorState {
  camera: { cameraMode: CameraMode };
  playback: PlaybackState;
  tool: ToolState;
  mobilePointSelection: MobilePointSelection | null;
  desktopCommentDraft: Extract<
    DesktopCommentSelection,
    { kind: "surface" }
  > | null;
  desktopCommentPanelSide: DesktopCommentPanelSide;
  chatComposer: { message: string };
  commentScenePreview: CommentScenePreview | null;
  sceneInteraction: {
    hoveredObjectId: string | null;
    selectedTarget: SceneSelectionTarget | null;
    widget: SceneWidgetMode;
  };
}
export type EditorStoreApi = StoreApi<EditorState>;
/** A fresh store per mounted project; no module-level singleton and no actions. */
export function createEditorStore(): EditorStoreApi {
  return createStore<EditorState>(() => ({
    camera: { cameraMode: "orbit" },
    playback: { elapsed: 0, pathPosition: 0, playing: false },
    tool: { activeTool: null, pendingCloud: null },
    mobilePointSelection: null,
    desktopCommentDraft: null,
    desktopCommentPanelSide: "left",
    chatComposer: { message: "" },
    commentScenePreview: null,
    sceneInteraction: {
      hoveredObjectId: null,
      selectedTarget: null,
      widget: "position",
    },
  }));
}
