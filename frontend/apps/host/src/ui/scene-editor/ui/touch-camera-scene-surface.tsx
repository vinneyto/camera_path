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
import { useLayoutEffect, useRef, type ReactNode } from "react";
import { SceneInputSurface } from "./scene-input-surface";
import { useTouchCameraGestures } from "./use-touch-camera-gestures";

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
  const { elapsed, playing } = usePlaybackState();
  const looking = useTouchCameraLook() !== null;
  const {
    setPlaying,
    setPlaybackFrame,
    toggleTouchCameraLook,
    endTouchCameraLook,
    moveTouchCameraLook,
  } = useEditorActions();
  const allowed = useSceneWriteGuard();
  const clock = getProjectClock(trajectory ?? null);
  const scroller = useRef<HTMLDivElement>(null);
  const appliedScroll = useRef<number | null>(null);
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
  const { cancel, ...gestures } = useTouchCameraGestures({
    eligible: eligible && !mobilePoint,
    looking,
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
  const range = Math.ceil(clock.duration * PIXELS_PER_SECOND);
  const scrollAt = (seconds: number) =>
    range *
    (inverted ? 1 - seconds / clock.duration : seconds / clock.duration);
  const target = enabled ? scrollAt(elapsed) : 0;

  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    if (!enabled) {
      appliedScroll.current = null;
      return;
    }
    const position = Math.max(0, Math.min(range, target));
    if (Math.abs(element.scrollTop - position) <= 1) return;
    element.scrollTop = position;
    appliedScroll.current = element.scrollTop;
  }, [enabled, range, target]);

  useLayoutEffect(() => {
    if (looking && !eligible) endTouchCameraLook();
  }, [eligible, endTouchCameraLook, looking]);

  return (
    <div
      ref={scroller}
      {...gestures}
      data-touch-camera-look={looking || undefined}
      data-touch-camera-scroll={enabled || undefined}
      className={
        enabled
          ? "h-full w-full overscroll-contain overflow-y-auto touch-pan-y [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          : "h-full w-full"
      }
      onScroll={(event) => {
        if (event.target !== event.currentTarget || !enabled || !allowed())
          return;
        const top = event.currentTarget.scrollTop;
        if (appliedScroll.current === top) return;
        cancel();
        events.emit("controlsChange", undefined);
        appliedScroll.current = top;
        if (playing) setPlaying(false);
        const ratio = range > 0 ? Math.max(0, Math.min(1, top / range)) : 0;
        setPlaybackFrame(
          clock.frameAt(clock.duration * (inverted ? 1 - ratio : ratio)),
        );
      }}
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
