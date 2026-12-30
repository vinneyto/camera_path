import type {
  AnchorCreate,
  ProjectedCompiledTrajectory,
  ProjectedPipelineDraft,
  SceneObject,
  ViewportAppearance,
} from "@camera-path/types/api";
import type { Anchor } from "@camera-path/types/project";
import type {
  CameraMode,
  CommentPreviewSurface,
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
}>;
export type SceneReviewBase = Readonly<{
  objects: SceneObject[];
  etag: string;
  appearance?: ViewportAppearance;
  anchors?: readonly Anchor[];
}>;
export type ProposedSceneAnchor = Readonly<{
  key: string; // React presentation key, not a persisted anchor ID.
  data: AnchorCreate;
}>;
// Object identity is the presentation generation, including each After toggle.
export type ScenePresentation = Readonly<{
  objects: readonly SceneObject[];
  trajectory?: ProjectedCompiledTrajectory;
  appearance?: ViewportAppearance;
  recreatedIds?: ReadonlySet<string>;
  draftPlacements?: ReadonlyMap<string, string>;
  commentSurfaces?: ReadonlyMap<string, CommentPreviewSurface>;
  draftAnchors?: readonly ProposedSceneAnchor[];
}>;
export type SceneReviewAfter = ScenePresentation &
  Readonly<{
    intent: SceneReviewIntent;
  }>;
/** Display-only bridge; neither presentation is a reviewed Apply handle. */
export type SceneApplyHandoff = Readonly<{
  held: ScenePresentation;
  /** Trajectory and optional LiDAR projection sampled from the actual draw. */
  heldTrajectory: ProjectedCompiledTrajectory | null;
  base: SceneReviewBase;
  heldAnchors?: readonly Anchor[];
  successor?: ScenePresentation;
  assetRecovery?: "refreshing" | "retry";
  assetRetry?: object;
}>;
/** Local loader continuity receipt; does not authorize review, picking or writes. */
export type PublishedSceneApply = Readonly<{
  successor: ScenePresentation;
  retry?: object;
  rendererCurrent: () => boolean;
}>;
export type CommentSceneProposalStatus = { revision: number } & (
  | { state: "included" }
  | { state: "canonical-conflict" | "preview-conflict"; reason: string }
);
export type PendingScenePreview = Readonly<{
  etag: string;
  presentation: ScenePresentation;
  status: ReadonlyMap<string, CommentSceneProposalStatus>;
  pairedCommentCamera?: NonNullable<SceneApplyHandoff["heldTrajectory"]>;
  before: SavedReviewSelection | null;
  /** One admitted trajectory proposal, accessible from any of its active peers. */
  trajectoryOwner?: { key: string; pinIds: readonly string[] };
  pipelines?: ReadonlyMap<string, ProjectedPipelineDraft | null>;
  publishedApply?: PublishedSceneApply;
  rendered: boolean;
}>;
export type SceneReview = Readonly<{
  intent: SceneReviewIntent;
  snapshot:
    | (ScenePresentation &
        Readonly<{
          base: SceneReviewBase;
          revision?: number;
          proposalId?: string;
        }>)
    | null;
  after: SceneReviewAfter | null;
  /** This presentation reached the renderer after required assets were ready. */
  rendered: boolean;
}>;
export type SceneReviewNotice = Readonly<
  {
    text: string;
    pinId?: string;
  } & (
    | { kind: "pending" | "uncertain" | "applied" | "not-applied" | "review" }
    | {
        kind: "rejected";
        conflict: boolean;
        pair: { etag: string; revision: number };
      }
  )
>;
export interface EditorState {
  sceneReviewAvailable: boolean;
  sceneReview: SceneReview | null;
  /** Last successful discovery in the current editor session, not preview readiness. */
  pendingSceneProposalPins: ReadonlySet<string>;
  pendingScenePreview: PendingScenePreview | null;
  /** One comment POST's display-only fence and old After identity, never a hit or review receipt. */
  heldCommentAfter: ScenePresentation | null;
  heldCommentAfterTrajectory: SceneApplyHandoff["heldTrajectory"];
  /** The old draw retired on paired camera evidence; keep the write/capture fence. */
  heldCommentAfterCameraOnly: boolean;
  /** Retire earlier surface gestures and drafts on bridge entry, even within a batched render. */
  commentSurfaceEpoch: number;
  sceneApplyHandoff: SceneApplyHandoff | null;
  sceneReviewNotice: SceneReviewNotice | null;
  sceneWriteEpoch: number;
  previewTrajectorySelected: boolean;
  trajectoryWriteEpoch: number;
  camera: { cameraMode: CameraMode };
  touchCameraLook: {
    entry: object;
    originPitch: number | null;
    yaw: number;
    pitch: number;
  } | null;
  playback: PlaybackState;
  tool: ToolState;
  mobilePointSelection: MobilePointSelection | null;
  mobilePointPresentedInCameraView: boolean;
  desktopCommentDraft: Extract<
    DesktopCommentSelection,
    { kind: "surface" }
  > | null;
  desktopCommentPanelSide: DesktopCommentPanelSide;
  chatComposer: { message: string };
  sceneInteraction: {
    hoveredObjectId: string | null;
    selectedTarget: SceneSelectionTarget | null;
    additionalObjectIds: readonly string[];
    groupPath: readonly string[];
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
    heldCommentAfter: null,
    heldCommentAfterTrajectory: null,
    heldCommentAfterCameraOnly: false,
    commentSurfaceEpoch: 0,
    sceneApplyHandoff: null,
    sceneReviewNotice: null,
    sceneWriteEpoch: 0,
    previewTrajectorySelected: false,
    trajectoryWriteEpoch: 0,
    camera: { cameraMode: "orbit" },
    touchCameraLook: null,
    playback: { elapsed: 0, pathPosition: 0, playing: false },
    tool: { activeTool: null, pendingCloud: null },
    mobilePointSelection: null,
    mobilePointPresentedInCameraView: false,
    desktopCommentDraft: null,
    desktopCommentPanelSide: "left",
    chatComposer: { message: "" },
    sceneInteraction: {
      hoveredObjectId: null,
      selectedTarget: null,
      additionalObjectIds: [],
      groupPath: [],
      widget: "position",
    },
  }));
}
