import type { OrbitCameraPose } from "@camera-path/scene-runtime/viewport/orbit-camera-port";
import type { AnchorPlacementDraft } from "@camera-path/scene-runtime/viewport/viewport-anchor-placement";
import type {
  CanvasCssPoint,
  CanvasSelectionHit,
} from "@camera-path/scene-runtime/viewport/viewport-canvas-selection";
import type { CommentSceneView } from "@camera-path/types/api";
import type { Vec3 } from "@camera-path/types/project";
import type {
  PlacementDraft,
  TransformDraft,
} from "@camera-path/scene-runtime/viewport/viewport-scene-edits";

export type EditorRenderer = "webgl" | "webgpu";

export interface EditorFrame {
  renderer: EditorRenderer;
  sequence: number;
  sceneView: CommentSceneView;
}

export interface EditorCapture extends EditorFrame {
  png: string;
  pixelWidth: number;
  pixelHeight: number;
}

export interface EditorCommentDraft {
  position: Vec3;
  sceneObjectId?: string | null;
  /** Optional initial composer text. Opening never submits it. */
  text?: string;
}

export interface EditorCommentDraftHandle {
  /** Send this draft's current composer contents; resolves on confirmed save. */
  submit(): Promise<void>;
}

/** Only mounted on the normal interactive project route. A handle cannot be reused after unmount. */
export interface EditorWindowApi {
  readonly projectId: string;
  getStatus(): {
    requestedRenderer: EditorRenderer;
    renderer: EditorRenderer | null;
    state: "loading" | "ready" | "error";
    error: string | null;
    canEdit: boolean;
  };
  getCamera(): OrbitCameraPose;
  setCamera(pose: OrbitCameraPose): void;
  resetCamera(): void;
  ready(): Promise<EditorFrame>;
  waitForFrame(): Promise<EditorFrame>;
  capture(): Promise<EditorCapture>;
  /** Uses top-left, canvas-local CSS pixels, not client coordinates or device pixels. */
  pick(point: CanvasCssPoint): CanvasSelectionHit | null;
  selectAt(point: CanvasCssPoint): CanvasSelectionHit | null;
  clearSelection(): void;
  openCommentDraft(draft: EditorCommentDraft): EditorCommentDraftHandle;
  beginPlacement(assetId: string): PlacementDraft;
  beginTransform(placementId: string): TransformDraft;
  /** Raise a saved spatial comment through the existing marker conversion. */
  beginAnchorPlacement(commentId: string): AnchorPlacementDraft;
}

declare global {
  interface Window {
    editor?: EditorWindowApi;
  }
}
