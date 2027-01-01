import type { CommentSceneView, LibraryAsset } from "./api";
import type { PathPosition } from "./path-position";
import type { Vec3 } from "./project";
export type EditorTool =
  "anchor-height" | "cloud" | "comment" | "object-transform";
export type SceneSelectionTarget =
  { kind: "object"; id: string } | { kind: "comment"; id: string };
export type DesktopCommentPanelSide = "left" | "right";
export const MAX_COMMENT_TEXT_LENGTH = 2000;
type BrowserCommentDraft = { readonly id: string; readonly text: string };
export type CommentPlacementFrame = Readonly<{
  elapsedSeconds: number;
  sceneView?: CommentSceneView;
  /** Local identity of the playback sample actually submitted by the renderer. */
  playback?: PlaybackState;
  /** Camera navigation generation; ordinary playback ticks do not advance it. */
  playbackEpoch?: number;
}>;
type GroupSurfaceDraft = {
  placementFrame?: CommentPlacementFrame;
  /** Canonical project revision of the raycast, not the later Send revision. */
  placementRevision?: number;
  /** Client-only validity of the exact assembled point picked on a group part. */
  placementCurrent?: () => boolean;
};
export type CommentPreviewSurface = Readonly<{
  proposalId: string;
  revision: number;
}>;
export type CommentPreviewHit = Readonly<{
  surface: CommentPreviewSurface;
  placementId: string;
  presentation: object;
}>;
export type DesktopCommentSelection =
  | (GroupSurfaceDraft & {
      kind: "surface";
      browserDraft?: BrowserCommentDraft;
      hit: {
        position: Vec3;
        normal: Vec3 | null;
        sceneObjectId: string | null;
        preview?: CommentPreviewHit;
      };
    })
  | { kind: "comment"; id: string };
export type MobilePointSelection =
  | (GroupSurfaceDraft & {
      kind: "surface";
      browserDraft?: BrowserCommentDraft;
      modelId: string | null;
      hit: { position: Vec3; normal: Vec3 | null; preview?: CommentPreviewHit };
    })
  | { kind: "comment"; id: string };
export type SceneWidgetMode = "position" | "rotation";
export type CameraMode = "orbit" | "trajectory";
export interface ToolState {
  readonly activeTool: EditorTool | null;
  readonly pendingCloud: LibraryAsset | null;
  readonly explicitPlacementConfirmation?: true;
  /** A placement preview armed by a held native modifier, not by an edit. */
  readonly commentPlacementModifier?: "Control" | "Meta";
}
export type TouchCameraRouteProgress = Readonly<{
  projectId: string;
  revision: number;
  progress: number;
}>;
export interface PlaybackState {
  /** @minimum 0 */
  readonly elapsed: number;
  /**
   * @minimum 0
   * @maximum 1
   */
  readonly pathPosition: PathPosition;
  readonly playing: boolean;
  /** Manual route travel, not a sample of the authored camera-progress track. */
  readonly touchRoute?: TouchCameraRouteProgress;
}
