"use client";

import { useEditorActions } from "@camera-path/actions";
import { useSceneWriteGuard } from "@camera-path/actions/use-scene-write-guard";
import { useDisplayedTrajectory } from "@camera-path/api/resources";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import {
  useCameraState,
  useEditorTool,
  useMobilePointSelection,
  usePlaybackState,
  useSceneReviewActive,
} from "@camera-path/store";
import { getProjectClock } from "@camera-path/trajectory-math";
import { useLayoutEffect, useRef, type ReactNode } from "react";
import { SceneInputSurface } from "./scene-input-surface";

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
  const { cameraMode } = useCameraState();
  const { activeTool } = useEditorTool();
  const mobilePoint = useMobilePointSelection();
  const review = useSceneReviewActive();
  const { trajectory } = useDisplayedTrajectory();
  const { elapsed, playing } = usePlaybackState();
  const { setPlaying, setPlaybackFrame } = useEditorActions();
  const allowed = useSceneWriteGuard();
  const clock = getProjectClock(trajectory ?? null);
  const scroller = useRef<HTMLDivElement>(null);
  const appliedScroll = useRef<number | null>(null);
  const enabled =
    mobile &&
    cameraMode === "trajectory" &&
    !recording &&
    !review &&
    activeTool === null &&
    !mobilePoint &&
    !!trajectory?.position_segments.length &&
    clock.duration > 0 &&
    clock.frameAt(0).cameraProgress !== null;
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

  return (
    <div
      ref={scroller}
      data-touch-camera-scroll={enabled || undefined}
      className={
        enabled
          ? "h-full w-full overscroll-contain overflow-y-auto touch-pan-y [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          : "h-full w-full"
      }
      onPointerDownCapture={(event) => {
        if (
          enabled &&
          playing &&
          event.pointerType === "touch" &&
          event.target instanceof HTMLCanvasElement &&
          allowed()
        )
          setPlaying(false);
      }}
      onScroll={(event) => {
        if (event.target !== event.currentTarget || !enabled || !allowed())
          return;
        const top = event.currentTarget.scrollTop;
        if (appliedScroll.current === top) return;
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
