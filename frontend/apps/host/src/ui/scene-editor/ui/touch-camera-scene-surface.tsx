"use client";

import { useEditorActions } from "@camera-path/actions";
import { useSceneWriteGuard } from "@camera-path/actions/use-scene-write-guard";
import { useDisplayedTrajectory } from "@camera-path/api/resources";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import {
  useCameraState,
  useEditorTool,
  usePresentedMobilePoint,
  usePlaybackState,
  useSceneReviewActive,
  useTouchCameraLook,
} from "@camera-path/store";
import { getProjectClock } from "@camera-path/trajectory-math";
import { useLayoutEffect, type ReactNode } from "react";
import { SceneInputSurface } from "./scene-input-surface";
import { useTouchCameraGestures } from "./use-touch-camera-gestures";
import { useTouchCameraScroll } from "./use-touch-camera-scroll";

const PIXELS_PER_SECOND = 72;

export function TouchCameraSceneSurface({
  children,
  recording,
  inverted = false,
}: {
  children: ReactNode;
  recording?: boolean;
  inverted?: boolean;
}) {
  const mobile = useMobileScene();
  const { events } = useViewportServices();
  const { cameraMode } = useCameraState();
  const { activeTool } = useEditorTool();
  const mobilePoint = usePresentedMobilePoint();
  const review = useSceneReviewActive();
  const { trajectory } = useDisplayedTrajectory();
  const { elapsed, playing, touchRoute } = usePlaybackState();
  const looking = useTouchCameraLook() !== null;
  const {
    getTouchScrollEpoch,
    scrollTouchCamera,
    setPlaying,
    toggleTouchCameraLook,
    endTouchCameraLook,
    moveTouchCameraLook,
  } = useEditorActions();
  const allowed = useSceneWriteGuard();
  const clock = getProjectClock(trajectory ?? null);
  const eligible =
    mobile &&
    cameraMode === "trajectory" &&
    !recording &&
    !review &&
    activeTool === null &&
    !!trajectory?.position_segments.length &&
    clock.duration > 0 &&
    clock.frameAt(0).cameraProgress !== null;
  const enabled = eligible && !mobilePoint && !looking;
  const range = Math.ceil(clock.duration * PIXELS_PER_SECOND);
  const progress =
    touchRoute &&
    touchRoute.projectId === trajectory?.project_id &&
    touchRoute.revision === trajectory.revision
      ? touchRoute.progress
      : (clock.frameAt(elapsed).cameraProgress ?? 0);
  const { retire, ...scroll } = useTouchCameraScroll({
    enabled,
    scope: clock,
    inverted,
    target: range * (inverted ? 1 - progress : progress),
    getEpoch: getTouchScrollEpoch,
    write(top, epoch) {
      if (!trajectory || !allowed()) return false;
      const ratio = Math.max(0, Math.min(1, top / range));
      const progress = inverted ? 1 - ratio : ratio;
      const changed = scrollTouchCamera(epoch, clock.duration * progress, {
        projectId: trajectory.project_id,
        revision: trajectory.revision,
        progress,
      });
      if (changed) events.emit("controlsChange", undefined);
      return changed;
    },
  });

  useTouchCameraGestures({
    scroller: scroll.ref,
    scope: clock,
    eligible: eligible && !mobilePoint,
    looking,
    onContact: retire,
    onTouchStart: () => {
      if (playing && allowed()) setPlaying(false);
    },
    onToggle: () => {
      if (allowed()) toggleTouchCameraLook();
    },
    onLook: (yaw, pitch) => {
      if (allowed()) moveTouchCameraLook(yaw, pitch);
    },
  });

  useLayoutEffect(() => {
    if (looking && !eligible) endTouchCameraLook();
  }, [eligible, endTouchCameraLook, looking]);

  return (
    <div
      {...scroll}
      data-touch-camera-look={looking || undefined}
      data-touch-camera-scroll={enabled || undefined}
      className={
        enabled
          ? "h-full w-full overscroll-contain overflow-y-auto touch-pan-y [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          : "h-full w-full"
      }
    >
      <div className={enabled ? "sticky top-0 h-full w-full" : "h-full w-full"}>
        <SceneInputSurface recording={recording} panY={enabled}>
          {children}
        </SceneInputSurface>
      </div>
      {enabled && <div aria-hidden="true" style={{ height: range }} />}
    </div>
  );
}
