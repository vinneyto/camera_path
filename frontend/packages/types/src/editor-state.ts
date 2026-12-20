import type { LibraryAsset } from "./api";
import type { PathPosition } from "./path-position";
import type { Vec3 } from "./project";
export type EditorTool =
  "anchor-height" | "cloud" | "comment" | "object-transform";
export type SceneSelectionTarget =
  { kind: "object"; id: string } | { kind: "comment"; id: string };
export type DesktopCommentPanelSide = "left" | "right";
export type DesktopCommentSelection =
  | {
      kind: "surface";
      hit: {
        position: Vec3;
        normal: Vec3 | null;
        sceneObjectId: string | null;
      };
    }
  | { kind: "comment"; id: string };
export type MobilePointSelection =
  | {
      kind: "surface";
      modelId: string | null;
      hit: { position: Vec3; normal: Vec3 | null };
    }
  | { kind: "comment"; id: string };
export type SceneWidgetMode = "position" | "rotation";
export type CameraMode = "orbit" | "trajectory";
export interface ToolState {
  readonly activeTool: EditorTool | null;
  readonly pendingCloud: LibraryAsset | null;
  readonly explicitPlacementConfirmation?: true;
}
export interface PlaybackState {
  /** @minimum 0 */
  readonly elapsed: number;
  /**
   * @minimum 0
   * @maximum 1
   */
  readonly pathPosition: PathPosition;
  readonly playing: boolean;
}
