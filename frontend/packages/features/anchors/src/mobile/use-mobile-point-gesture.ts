"use client";

import { type MobilePointSelection } from "@camera-path/types/editor-state";
import { useEditorActions } from "@camera-path/actions";
import { useOnSceneWriteRetirement } from "@camera-path/actions/use-on-scene-write-retirement";
import { useSceneWriteGuard } from "@camera-path/actions/use-scene-write-guard";
import { usePlaybackState } from "@camera-path/store";
import { useSceneEvent } from "@camera-path/scene-runtime/viewport/use-scene-event";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { useThree } from "@react-three/fiber";
import { useEffect, useEffectEvent, useRef } from "react";
import { flushSync } from "react-dom";

import { createPointLongPress } from "./create-point-long-press";

export function useMobilePointGesture(
  enabled: boolean,
  canStart: boolean,
  select: (value: MobilePointSelection) => void,
) {
  const canvas = useThree((state) => state.gl.domElement);
  const { events, frameCapture } = useViewportServices();
  const gesture = useRef<ReturnType<typeof createPointLongPress> | null>(null);
  const contact = useRef<{
    current: () => boolean;
    startedPlaying: boolean;
    frameCurrent: (
      frame?: import("@camera-path/types/editor-state").CommentPlacementFrame,
    ) => boolean;
  }>(undefined);
  const allowed = useSceneWriteGuard();
  const {
    isCommentPreviewHitCurrent,
    captureCommentSurface,
    capturePausedCameraCommentContact,
    setPlaying,
  } = useEditorActions();
  const { playing } = usePlaybackState();
  useOnSceneWriteRetirement(() => gesture.current?.reset());
  const canStartHold = useEffectEvent(() => canStart && allowed());
  const isPlaying = useEffectEvent(() => playing);
  const open = useEffectEvent(
    (point: Extract<MobilePointSelection, { kind: "surface" }>) => {
      if (
        contact.current?.current() &&
        contact.current.frameCurrent(point.placementFrame) &&
        (!point.hit.preview || isCommentPreviewHitCurrent(point.hit.preview))
      )
        select(point);
    },
  );

  useEffect(() => {
    if (!enabled) return;
    const hold = createPointLongPress(
      (point) => flushSync(() => open(point)),
      // Window capture runs before the scene raycast. A synchronous change from
      // flushing damping happens before the current hit can arm the hold.
      () => events.emit("stopOrbitInertia", undefined),
    );
    gesture.current = hold;
    const window = canvas.ownerDocument.defaultView!;
    let released: ReturnType<typeof hold.release> = null;
    const down = (event: PointerEvent) => {
      released = null;
      const current = captureCommentSurface();
      const starts = event.target === canvas && canStartHold() && current();
      if (event.isPrimary && event.pointerType === "touch")
        contact.current = starts
          ? {
              current,
              startedPlaying: isPlaying(),
              frameCurrent: capturePausedCameraCommentContact(),
            }
          : undefined;
      hold.down(event, starts);
    };
    const release = (event: PointerEvent) => {
      released = hold.release(event);
    };
    const touchEnd = (event: TouchEvent) => {
      if (!released) return;
      const point = released;
      released = null;
      if (!contact.current?.current()) return;
      // Focus within the native release to allow the iOS software keyboard.
      // Suppress the compatibility mouse event that could move focus to the scene.
      event.preventDefault();
      events.emit("focusMobilePoint", point);
    };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointermove", hold.move, true);
    window.addEventListener("pointerup", release, true);
    window.addEventListener("touchend", touchEnd, {
      capture: true,
      passive: false,
    });
    window.addEventListener("pointercancel", hold.end, true);
    window.addEventListener("lostpointercapture", hold.end, true);
    window.addEventListener("blur", hold.reset);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointermove", hold.move, true);
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("touchend", touchEnd, true);
      window.removeEventListener("pointercancel", hold.end, true);
      window.removeEventListener("lostpointercapture", hold.end, true);
      window.removeEventListener("blur", hold.reset);
      hold.reset();
      gesture.current = null;
      contact.current = undefined;
    };
  }, [
    canvas,
    enabled,
    events,
    captureCommentSurface,
    capturePausedCameraCommentContact,
  ]);

  useSceneEvent("surfacePointerDown", ({ hit, event }) => {
    const active = contact.current;
    // The scroller may already have paused Play during event capture. A
    // playing contact must still use the frame from its actual raycast.
    if (
      !active?.current() ||
      !active.frameCurrent(hit.placementFrame) ||
      (active.startedPlaying && !hit.placementFrame)
    )
      return;
    const placement = hit.groupCommentPlacement;
    gesture.current?.hit(
      event.nativeEvent,
      {
        kind: "surface",
        ...(placement && {
          placementCurrent: placement.isWritable ?? placement.isCurrent,
        }),
        ...(hit.placementFrame && { placementFrame: hit.placementFrame }),
        modelId: hit.sceneObjectId ?? null,
        hit: {
          position: placement?.assembledPosition ?? hit.position,
          normal: hit.normal,
          ...(hit.commentPreview && { preview: hit.commentPreview }),
        },
      },
      () => {
        if (hit.placementFrame)
          frameCapture.retainCommentPlacement(
            hit.placementFrame,
            !!hit.commentPreview,
          );
        if (active.startedPlaying) setPlaying(false);
      },
      () =>
        active.current() &&
        active.frameCurrent(hit.placementFrame) &&
        (placement?.isCurrent() ?? true),
    );
  });
  useSceneEvent("controlsChange", () => gesture.current?.cancel());
}
