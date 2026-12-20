import type {
  CollapseAnchorMarker,
  RaiseCommentMarker,
} from "@camera-path/types/api";
import type { Vec3 } from "@camera-path/types/project";

export interface SceneMarkerConversion {
  request: CollapseAnchorMarker | RaiseCommentMarker;
  revision: string;
  // Client-only snapshot; the API accepts just the conversion request.
  sourcePosition: Vec3;
  assertCurrent?(): void;
}

export const SCENE_MARKER_CONVERSION = "scene-marker-conversion";

export function sceneMarkerConversionKey(projectId: string) {
  return [SCENE_MARKER_CONVERSION, projectId] as const;
}
