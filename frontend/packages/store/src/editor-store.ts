import type { SceneObject } from "@camera-path/types/api";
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

export type SavedReviewSelection = Extract<
  DesktopCommentSelection,
  { kind: "comment" }
>;
export type SceneReviewIntent = Readonly<{
  projectId: string;
  layout: "desktop" | "mobile";
  selection: SavedReviewSelection;
  signal: AbortSignal;
  versionId?: string;
}>;
export type SceneReviewBase = Readonly<{
  objects: SceneObject[];
  etag: string;
}>;
// Object identity is the presentation generation, including each After toggle.
export type ScenePresentation = Readonly<{
  objects: readonly SceneObject[];
  recreatedIds?: ReadonlySet<string>;
  draftPlacements?: ReadonlyMap<string, string>;
}>;
export type SceneReviewAfter = ScenePresentation &
  Readonly<{
    intent: SceneReviewIntent;
  }>;
/** Display-only bridge; neither presentation is a reviewed Apply handle. */
export type SceneApplyHandoff = Readonly<{
  held: ScenePresentation;
  base: SceneReviewBase;
  successor?: ScenePresentation;
  assetRecovery?: "refreshing" | "retry";
  assetRetry?: object;
}>;
export type CommentSceneProposalStatus = { revision: number } & (
  | { state: "included" }
  | { state: "canonical-conflict" | "preview-conflict"; reason: string }
);
export type PendingScenePreview = Readonly<{
  etag: string;
  presentation: ScenePresentation;
  status: ReadonlyMap<string, CommentSceneProposalStatus>;
  before: SavedReviewSelection | null;
  rendered: boolean;
}>;
export type SceneReview = Readonly<{
  intent: SceneReviewIntent;
  snapshot: Readonly<{
    base: SceneReviewBase;
    before?: ScenePresentation;
    presentation: ScenePresentation;
    revision?: number;
    reviewToken?: string;
  }> | null;
  after: SceneReviewAfter | null;
  /** This presentation reached the renderer after required assets were ready. */
  rendered: boolean;
}>;
export type SceneReviewNotice = Readonly<
  {
    text: string;
    pinId?: string;
    versionId?: string;
  } & (
    | { kind: "pending" | "uncertain" | "applied" | "not-applied" | "review" }
    | {
        kind: "rejected";
        conflict: boolean;
        pair: { etag: string; revision: number };
      }
  )
>;
export type SceneProposalApplyRecovery = Readonly<{
  pinId: string;
  versionId: string;
  acknowledged: boolean;
  refreshing: boolean;
}>;
export interface EditorState {
  sceneReviewAvailable: boolean;
  sceneReview: SceneReview | null;
  /** Last successful discovery in the current editor session, not preview readiness. */
  pendingSceneProposalPins: ReadonlySet<string>;
  pendingScenePreview: PendingScenePreview | null;
  sceneApplyHandoff: SceneApplyHandoff | null;
  sceneReviewNotice: SceneReviewNotice | null;
  sceneProposalApplyRecovery: readonly SceneProposalApplyRecovery[];
  sceneWriteEpoch: number;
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
    sceneReviewAvailable: false,
    sceneReview: null,
    pendingSceneProposalPins: new Set<string>(),
    pendingScenePreview: null,
    sceneApplyHandoff: null,
    sceneReviewNotice: null,
    sceneProposalApplyRecovery: [],
    sceneWriteEpoch: 0,
    camera: { cameraMode: "orbit" },
    playback: { elapsed: 0, pathPosition: 0, playing: false },
    tool: { activeTool: null, pendingCloud: null },
    mobilePointSelection: null,
    desktopCommentDraft: null,
    desktopCommentPanelSide: "left",
    chatComposer: { message: "" },
    sceneInteraction: {
      hoveredObjectId: null,
      selectedTarget: null,
      widget: "position",
    },
  }));
}
