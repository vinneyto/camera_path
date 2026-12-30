"use client";
import { useDisplayedTrajectory } from "@camera-path/api/resources";
import { useCameraState, usePlaybackState } from "@camera-path/store";

import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { createProjectTimeline } from "@camera-path/trajectory-math";
import { useLayoutEffect } from "react";
import { DepthOfField } from "./depth-of-field";
import { DepthOfFieldFocusHelper } from "./depth-of-field-focus-helper";
export function DepthOfFieldScene() {
  const { trajectory } = useDisplayedTrajectory();
  const playback = usePlaybackState();
  const mode = useCameraState().cameraMode;
  const { depthSupported, radius, requestDepth } = useSceneServices();
  const authored = trajectory?.timeline?.depth_of_field;
  const timed = !!authored && authored !== "legacy";
  const keyframe = createProjectTimeline(trajectory ?? null).depthOfFieldAt(
    playback.elapsed,
    mode === "trajectory" ? playback.touchRoute : undefined,
  );
  const hasLegacyRoute = !!trajectory?.position_segments.length;
  const enabled =
    depthSupported &&
    (timed || (hasLegacyRoute && mode === "trajectory")) &&
    keyframe !== null;
  useLayoutEffect(() => {
    requestDepth("depth-of-field.scene", enabled);
    return () => requestDepth("depth-of-field.scene", false);
  }, [enabled, requestDepth]);
  if (!depthSupported || !keyframe || (!timed && !hasLegacyRoute)) return null;
  return !enabled ? (
    radius !== null && (
      <DepthOfFieldFocusHelper
        fallbackRayLength={radius * 4}
        focus={keyframe.focus}
      />
    )
  ) : (
    <DepthOfField
      bokeh={keyframe.bokeh_scale}
      deterministic={timed}
      focalLength={Math.max((radius ?? 1) * keyframe.focus_range_scale, 0.001)}
      focus={keyframe.focus}
    />
  );
}
