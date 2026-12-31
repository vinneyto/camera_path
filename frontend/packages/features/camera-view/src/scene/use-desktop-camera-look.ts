"use client";

import { useSceneWriteGuard } from "@camera-path/actions/use-scene-write-guard";
import { SELECT_CLICK_MAX_DISTANCE } from "@camera-path/scene-runtime/interaction/constants";
import { useTrajectoryCameraDrive } from "@camera-path/scene-runtime/viewport/trajectory-pose-provider";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { useThree } from "@react-three/fiber";
import { useLayoutEffect, useRef, useState } from "react";
import { Vector3, type Quaternion } from "three";
import { DesktopCameraLook } from "../lib/desktop-camera-look";

export function useDesktopCameraLook(enabled: boolean) {
  const { trajectoryScope: scope, cameraInput } = useTrajectoryCameraDrive();
  const camera = useThree((state) => state.camera);
  const canvas = useThree((state) => state.gl.domElement);
  const { events } = useViewportServices();
  const mobile = useMobileScene();
  const allowed = useSceneWriteGuard();
  const [look] = useState(() => new DesktopCameraLook());
  const admission = useRef<(() => boolean) | null>(null);
  const dragClick = useRef<number | null>(null);

  // Recognition owns this contact's click even after motion is retired.
  // Keep the fence on the canvas through a Camera View/Orbit switch.
  useLayoutEffect(() => {
    const view = canvas.ownerDocument.defaultView;
    if (!view) return;

    function nextDown(event: PointerEvent) {
      if (
        event.pointerType === "mouse" &&
        event.button === 0 &&
        event.pointerId === dragClick.current
      )
        dragClick.current = null;
    }

    function click(event: MouseEvent) {
      const owner = dragClick.current;
      if (
        owner === null ||
        event.target !== canvas ||
        event.button !== 0 ||
        event.detail === 0 ||
        ("pointerId" in event && event.pointerId !== owner)
      )
        return;
      dragClick.current = null;
      event.preventDefault();
      event.stopImmediatePropagation();
    }

    view.addEventListener("pointerdown", nextDown, true);
    canvas.addEventListener("click", click, true);
    return () => {
      view.removeEventListener("pointerdown", nextDown, true);
      canvas.removeEventListener("click", click, true);
      dragClick.current = null;
    };
  }, [canvas]);

  useLayoutEffect(() => {
    if (!enabled || mobile || !scope) return;
    const surface = canvas.closest("[data-scene-input-surface]");
    const view = canvas.ownerDocument.defaultView;
    if (!surface || !view) return;

    look.reset();
    look.setUp(new Vector3(...scope.camera_track.world_up));
    let playing = false;
    let elapsed = 0;
    let available = true;
    let pointer: {
      id: number;
      x: number;
      y: number;
      dragging: boolean;
    } | null = null;
    const canLook = () =>
      available &&
      surface.contains(canvas) &&
      canvas.isConnected &&
      !surface.hasAttribute("data-project-recording") &&
      allowed() &&
      cameraInput.isAllowed();
    admission.current = canLook;

    function finish() {
      const current = pointer;
      pointer = null;
      if (current?.dragging && canvas.hasPointerCapture(current.id))
        canvas.releasePointerCapture(current.id);
    }

    function reset() {
      finish();
      look.reset();
    }

    function modified(event: MouseEvent) {
      return event.ctrlKey || event.metaKey || event.altKey || event.shiftKey;
    }

    function down(event: PointerEvent) {
      if (event.target !== canvas || event.pointerType !== "mouse") return;
      if (
        event.defaultPrevented ||
        !event.isPrimary ||
        event.button !== 0 ||
        event.buttons !== 1 ||
        modified(event) ||
        playing ||
        !canLook() ||
        !cameraInput.canStartLook()
      )
        return;
      pointer = {
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        dragging: false,
      };
    }

    function move(event: PointerEvent) {
      const current = pointer;
      if (!current || current.id !== event.pointerId) return;
      if (
        playing ||
        !canLook() ||
        !cameraInput.canStartLook() ||
        event.buttons !== 1 ||
        modified(event)
      ) {
        finish();
        return;
      }
      const dx = event.clientX - current.x;
      const dy = event.clientY - current.y;
      if (!current.dragging) {
        if (event.target !== canvas) return finish();
        if (Math.hypot(dx, dy) <= SELECT_CLICK_MAX_DISTANCE) return;
        if (!look.begin(elapsed, camera.quaternion)) return finish();
        canvas.setPointerCapture(event.pointerId);
        current.dragging = true;
        dragClick.current = event.pointerId;
      }
      look.move(dx, dy);
      current.x = event.clientX;
      current.y = event.clientY;
    }

    function up(event: PointerEvent) {
      if (!pointer || pointer.id !== event.pointerId) return;
      finish();
    }

    function cancel(event: PointerEvent) {
      if (pointer?.id === event.pointerId) reset();
    }

    function blur() {
      if (pointer) reset();
    }

    function disconnect() {
      available = false;
      reset();
    }

    function reconnect() {
      available = true;
    }

    function returnToTimeline() {
      if (!canLook()) return;
      finish();
      look.returnToTimeline(camera.quaternion);
    }

    // Playback and input-owner changes are authoritative before React commits.
    const stopCameraInput = cameraInput.observe((next, previous, eligible) => {
      playing = next.playing;
      elapsed = next.elapsed;
      if (!eligible) reset();
      else if (!cameraInput.canStartLook()) {
        finish();
        // Placement owns the displayed heading, including a partially returned look.
        if (cameraInput.hasDesktopCommentDraft())
          look.begin(elapsed, camera.quaternion);
      } else if (playing && !previous.playing) returnToTimeline();
      else if (elapsed !== previous.elapsed) finish();
    });
    const stopWheel = events.subscribe(
      "cameraWheelTravelAccepted",
      (accepted) => {
        if (accepted.canvas === canvas) returnToTimeline();
      },
    );
    const recording = new MutationObserver(() => {
      if (surface.hasAttribute("data-project-recording")) reset();
    });
    recording.observe(surface, {
      attributes: true,
      attributeFilter: ["data-project-recording"],
    });
    canvas.addEventListener("pointerdown", down);
    canvas.addEventListener("lostpointercapture", cancel);
    canvas.addEventListener("webglcontextlost", disconnect);
    canvas.addEventListener("webglcontextrestored", reconnect);
    canvas.addEventListener("camera-path-device-lost", disconnect);
    view.addEventListener("pointermove", move, true);
    view.addEventListener("pointerup", up, true);
    view.addEventListener("pointercancel", cancel, true);
    view.addEventListener("blur", blur);
    return () => {
      admission.current = null;
      stopCameraInput();
      stopWheel();
      recording.disconnect();
      canvas.removeEventListener("pointerdown", down);
      canvas.removeEventListener("lostpointercapture", cancel);
      canvas.removeEventListener("webglcontextlost", disconnect);
      canvas.removeEventListener("webglcontextrestored", reconnect);
      canvas.removeEventListener("camera-path-device-lost", disconnect);
      view.removeEventListener("pointermove", move, true);
      view.removeEventListener("pointerup", up, true);
      view.removeEventListener("pointercancel", cancel, true);
      view.removeEventListener("blur", blur);
      reset();
    };
  }, [
    allowed,
    camera,
    cameraInput,
    canvas,
    enabled,
    events,
    look,
    mobile,
    scope,
  ]);

  return function sampleDesktopLook(elapsed: number, authored: Quaternion) {
    // Record the authored frame even when blocked; never present a look offset
    // without live admission. A new contact may start once admission returns.
    if (!admission.current?.()) look.reset();
    return look.sample(performance.now(), elapsed, authored);
  };
}
