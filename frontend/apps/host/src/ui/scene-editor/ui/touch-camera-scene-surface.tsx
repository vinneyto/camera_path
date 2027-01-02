"use client";

import { useEditorActions } from "@camera-path/actions";
import { useSceneWriteGuard } from "@camera-path/actions/use-scene-write-guard";
import { useDisplayedTrajectory } from "@camera-path/api/resources";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import {
  useCameraState,
  useEditorStoreApi,
  useEditorTool,
  usePresentedMobilePoint,
  usePlaybackState,
  useSceneReviewActive,
  useTouchCameraLook,
} from "@camera-path/store";
import { getProjectClock } from "@camera-path/trajectory-math";
import { useEffectEvent, useLayoutEffect, type ReactNode } from "react";
import { hasNativeCameraMotion } from "./has-native-camera-motion";
import { isSceneOverlayWheelTarget } from "./is-scene-overlay-wheel-target";
import { SceneInputSurface } from "./scene-input-surface";
import { useCameraWheelAuthority } from "./use-camera-wheel-authority";
import { useTouchCameraGestures } from "./use-touch-camera-gestures";
import { useTouchCameraScroll } from "./use-touch-camera-scroll";

const PIXELS_PER_SECOND = 72;
const WHEEL_LINE_PIXELS = 16;

export function TouchCameraSceneSurface({
  children,
  recording,
  inverted = false,
  wheelInverted = false,
}: {
  children: ReactNode;
  recording?: boolean;
  inverted?: boolean;
  wheelInverted?: boolean;
}) {
  const mobile = useMobileScene();
  const { events, frameCapture } = useViewportServices();
  const { cameraMode } = useCameraState();
  const { activeTool } = useEditorTool();
  const mobilePoint = usePresentedMobilePoint();
  const review = useSceneReviewActive();
  const { trajectory } = useDisplayedTrajectory();
  const { elapsed, touchRoute } = usePlaybackState();
  const store = useEditorStoreApi();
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
  const wheelAuthority = useCameraWheelAuthority(trajectory);
  const clock = getProjectClock(trajectory ?? null);
  const nativePosition = trajectory?.timeline?.camera_position;
  const canTravel =
    !recording &&
    clock.duration > 0 &&
    (nativePosition
      ? hasNativeCameraMotion(trajectory)
      : !!trajectory?.position_segments.length &&
        clock.frameAt(0).cameraProgress !== null);
  const eligible =
    canTravel && cameraMode === "trajectory" && !review && activeTool === null;
  const canLook = mobile && eligible;
  const canSeek = eligible && !mobilePoint && !looking;
  const enabled = mobile && canSeek;
  const range = Math.ceil(clock.duration * PIXELS_PER_SECOND);
  const maximumTravel = nativePosition ? clock.duration : 1;
  const pixelsPerTravel = nativePosition ? PIXELS_PER_SECOND : range;

  function travelAt(time: number, route: typeof touchRoute) {
    const frame = clock.frameAt(time);
    if (nativePosition) return frame.elapsed;
    return route &&
      route.projectId === trajectory?.project_id &&
      route.revision === trajectory.revision
      ? route.progress
      : (frame.cameraProgress ?? 0);
  }

  function seek(travel: number, epoch: number) {
    if (!trajectory || !allowed()) return false;
    const position = Math.max(0, Math.min(maximumTravel, travel));
    const frame = clock.frameAt(
      nativePosition ? position : clock.duration * position,
    );
    // A native track already samples authored seconds (even along a curve).
    // Only the compatibility path overrides authored progress during travel.
    const changed = nativePosition
      ? scrollTouchCamera(epoch, frame)
      : scrollTouchCamera(
          epoch,
          { ...frame, pathPosition: position },
          {
            projectId: trajectory.project_id,
            revision: trajectory.revision,
            progress: position,
          },
        );
    if (changed) events.emit("controlsChange", undefined);
    return changed;
  }

  const top = travelAt(elapsed, touchRoute) * pixelsPerTravel;
  const { retire, ...scroll } = useTouchCameraScroll({
    enabled,
    scope: clock,
    inverted,
    target: inverted ? range - top : top,
    getEpoch: getTouchScrollEpoch,
    write(top, epoch) {
      return seek((inverted ? range - top : top) / pixelsPerTravel, epoch);
    },
  });

  const wheel = useEffectEvent((event: WheelEvent, surface: HTMLDivElement) => {
    const mode = event.deltaMode;
    const target = event.target;
    if (
      !canTravel ||
      mobile ||
      !(target instanceof Element) ||
      !surface.isConnected ||
      !surface.contains(target) ||
      !event.cancelable ||
      event.defaultPrevented ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.altKey ||
      !Number.isFinite(event.deltaY) ||
      Math.abs(event.deltaY) <= Math.abs(event.deltaX)
    )
      return;
    let canvas: HTMLCanvasElement;
    if (target instanceof HTMLCanvasElement) {
      canvas = target;
    } else {
      const input = frameCapture.readRendererInput();
      if (
        !input ||
        !surface.contains(input.htmlTarget) ||
        !isSceneOverlayWheelTarget(target, input.htmlTarget)
      )
        return;
      canvas = input.canvas;
    }
    const pixels =
      (wheelInverted ? -event.deltaY : event.deltaY) *
      (mode === WheelEvent.DOM_DELTA_LINE
        ? WHEEL_LINE_PIXELS
        : mode === WheelEvent.DOM_DELTA_PAGE
          ? surface.clientHeight
          : 1);
    // Mode and playback may legitimately move ahead of React. The sampled
    // clock, however, must still belong to the live display and renderer.
    const state = store.getState();
    if (
      state.camera.cameraMode !== "trajectory" ||
      !wheelAuthority(state, canvas)
    )
      return;
    const { elapsed, touchRoute, playing } = state.playback;
    const current = travelAt(elapsed, touchRoute);
    const next = Math.max(
      0,
      Math.min(maximumTravel, current + pixels / pixelsPerTravel),
    );
    if (next === current && !playing) return;
    if (seek(next, getTouchScrollEpoch())) {
      event.preventDefault();
      // The old Orbit listener may still be attached during same-turn entry.
      event.stopPropagation();
      events.emit("cameraWheelTravelAccepted", { canvas });
    }
  });
  const scroller = scroll.ref;
  useLayoutEffect(() => {
    const surface = scroller.current;
    if (!surface || mobile || !canTravel) return;
    // Intercept the canvas before stale OrbitControls can see it. Let HTML
    // descendants handle their native wheel first (e.g. a scrollable label).
    // These disjoint paths consume the original event, never relay one.
    const onCanvas = (event: WheelEvent) => {
      if (event.target instanceof HTMLCanvasElement) wheel(event, surface);
    };
    const onOverlay = (event: WheelEvent) => {
      if (!(event.target instanceof HTMLCanvasElement)) wheel(event, surface);
    };
    surface.addEventListener("wheel", onCanvas, {
      capture: true,
      passive: false,
    });
    surface.addEventListener("wheel", onOverlay, { passive: false });
    return () => {
      surface.removeEventListener("wheel", onCanvas, true);
      surface.removeEventListener("wheel", onOverlay);
    };
  }, [scroller, mobile, canTravel]);

  useTouchCameraGestures({
    scroller: scroll.ref,
    scope: clock,
    eligible: canLook && !mobilePoint,
    looking,
    onContact: retire,
    onTouchStart: () => {
      if (store.getState().playback.playing && allowed()) setPlaying(false);
    },
    onToggle: () => {
      if (allowed()) toggleTouchCameraLook();
    },
    onLook: (yaw, pitch) => {
      if (allowed()) moveTouchCameraLook(yaw, pitch);
    },
  });

  useLayoutEffect(() => {
    if (looking && !canLook) endTouchCameraLook();
  }, [canLook, endTouchCameraLook, looking]);

  return (
    <div
      {...scroll}
      data-desktop-camera-wheel={(eligible && !mobile) || undefined}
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
