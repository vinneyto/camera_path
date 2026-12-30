import { useMemo, useState } from "react";
import { useThree } from "@react-three/fiber";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import {
  ViewportTimelineFrame,
  type ViewportTimelineSource,
} from "@camera-path/scene-runtime/viewport/viewport-timeline-frame";
import type { GaussianRenderingBackend } from "@camera-path/scene-runtime/surface";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";

export function useSceneTimelineOwner(
  backend: GaussianRenderingBackend,
  visibilitySource?: ViewportTimelineSource,
  savedTrajectory?: CompiledTrajectory,
) {
  const scene = useThree((s) => s.scene);
  const { setTimelineCommentOffsets } = useViewportServices();
  const timelineOwner = useMemo(
    () => new ViewportTimelineFrame(scene, backend, setTimelineCommentOffsets),
    [scene, backend, setTimelineCommentOffsets],
  );
  const [timelineEnabled, setTimelineEnabled] = useState(!!visibilitySource);
  // Retain the submitter after disable/removal until it can restore authored
  // pixels and ordinary picking together, even across a pending Spark sort.
  if (visibilitySource && !timelineEnabled) setTimelineEnabled(true);
  const canonicalVisibilityMayAffectCapture =
    savedTrajectory?.timeline?.visibility_tracks?.some(
      (track) => track.enabled !== false && track.keys.length > 0,
    ) === true ||
    savedTrajectory?.timeline?.explode_tracks?.some(
      (track) => track.enabled !== false && track.keys.length > 0,
    ) === true ||
    savedTrajectory?.timeline?.drop_in_tracks?.some(
      (track) => track.enabled !== false,
    ) === true ||
    savedTrajectory?.timeline?.fade_in_tracks?.some(
      (track) => track.enabled !== false,
    ) === true ||
    savedTrajectory?.timeline?.fade_out_tracks?.some(
      (track) => track.enabled !== false,
    ) === true;
  return {
    timelineOwner,
    timelineEnabled,
    canonicalVisibilityMayAffectCapture,
  };
}
