"use client";

import { useEditorActions } from "@camera-path/actions";
import { useSceneWriteGuard } from "@camera-path/actions/use-scene-write-guard";
import { SELECT_CLICK_MAX_DISTANCE } from "@camera-path/scene-runtime/interaction/constants";
import { useTrajectoryCameraDrive } from "@camera-path/scene-runtime/viewport/trajectory-pose-provider";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { createProjectTimeline } from "@camera-path/trajectory-math";
import { useThree } from "@react-three/fiber";
import { useLayoutEffect, useRef, useState } from "react";
import { Matrix4, Vector3, type Quaternion } from "three";
import { DesktopCameraFlight } from "../lib/desktop-camera-flight";
import { getFlightKey } from "../lib/get-flight-key";
import { DesktopCameraLook } from "../lib/desktop-camera-look";

export function useDesktopCameraLook(enabled: boolean) {
  const { trajectoryScope: scope, cameraInput } = useTrajectoryCameraDrive();
  const returnTimeline = createProjectTimeline(scope);
  const camera = useThree((state) => state.camera);
  const get = useThree((state) => state.get);
  const canvas = useThree((state) => state.gl.domElement);
  const { events, frameCapture } = useViewportServices();
  const mobile = useMobileScene();
  const allowed = useSceneWriteGuard();
  const { connectDesktopCameraFlight, setPlaying } = useEditorActions();
  const [flight] = useState(() => new DesktopCameraFlight());
  const resumeAfterDraw = useRef<
    ((position: Vector3, orientation: Quaternion) => void) | null
  >(null);
  const returnAt = useRef<
    { pathPosition: number; elapsed: number } | undefined
  >(undefined);
  const keyboardAdmission = useRef<(() => boolean) | null>(null);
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
    let sceneOwnsKeyboard = false;
    let pendingFrame: AbortController | null = null;
    const doc = canvas.ownerDocument;
    const acceptsKeyboard = () => {
      const focused = doc.activeElement;
      return (
        sceneOwnsKeyboard &&
        (!focused ||
          focused === doc.body ||
          focused === canvas ||
          focused === doc.documentElement) &&
        !doc.querySelector('dialog[open], [aria-modal="true"]') &&
        doc.visibilityState !== "hidden" &&
        cameraInput.canStartFlight()
      );
    };
    keyboardAdmission.current = acceptsKeyboard;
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
      flight.reset();
      pendingFrame?.abort();
      pendingFrame = null;
      returnAt.current = undefined;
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
        flight.isReturning() ||
        (flight.isActive() && cameraInput.hasOpenComment()) ||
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
      if (event.pointerType === "mouse" && event.target === canvas)
        sceneOwnsKeyboard = true;
      const current = pointer;
      if (!current || current.id !== event.pointerId) return;
      if (
        playing ||
        flight.isReturning() ||
        (flight.isActive() && cameraInput.hasOpenComment()) ||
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
      if (pointer?.id === event.pointerId) {
        if (flight.isActive()) finish();
        else reset();
      }
    }

    function blur() {
      flight.clearKeys();
      sceneOwnsKeyboard = false;
      if (pointer && !flight.isActive()) reset();
      else finish();
    }

    function claimKeyboard(event: PointerEvent) {
      sceneOwnsKeyboard =
        event.target === canvas && event.pointerType === "mouse";
      if (!sceneOwnsKeyboard) flight.clearKeys();
    }

    function ignoreKeyboard() {
      if (!acceptsKeyboard()) flight.clearKeys();
    }

    function keydown(event: KeyboardEvent) {
      const key = getFlightKey(event);
      if (
        (key !== "w" && key !== "a" && key !== "s" && key !== "d") ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.isComposing ||
        event.defaultPrevented ||
        (event.target instanceof Element &&
          !!event.target.closest(
            "input,textarea,select,[contenteditable], [role=textbox]",
          )) ||
        event.repeat ||
        playing ||
        !canLook() ||
        !acceptsKeyboard() ||
        flight.isReturning()
      )
        return;
      if (!flight.isActive() && !look.begin(elapsed, camera.quaternion)) return;
      event.preventDefault();
      flight.press(key, camera.position, performance.now());
    }

    function keyup(event: KeyboardEvent) {
      flight.release(getFlightKey(event));
    }

    function disconnect() {
      available = false;
      reset();
    }

    function reconnect() {
      available = true;
    }

    function returnToTimeline() {
      if (!canLook() || flight.isActive()) return;
      finish();
      look.returnToTimeline(camera.quaternion);
    }

    const stopFlight = connectDesktopCameraFlight({
      isActive: () => flight.isActive(),
      reset,
      beginReturn(restartAt) {
        if (!canLook() || !flight.isActive()) return false;
        if (cameraInput.hasOpenComment()) return true;
        if (flight.isReturning()) return true;
        finish();
        returnAt.current = restartAt;
        return flight.beginReturn(camera.position, camera.quaternion);
      },
    });
    resumeAfterDraw.current = (position, orientation) => {
      if (pendingFrame) return;
      const rendererCurrent = frameCapture.capturePresentedRenderer(canvas);
      if (!rendererCurrent) return;
      const expected = new Matrix4()
        .compose(position, orientation, new Vector3(1, 1, 1))
        .invert()
        .toArray();
      const heldTime = elapsed;
      const wait = new AbortController();
      pendingFrame = wait;
      // Only a successful presentation can acknowledge the final pose. A
      // scheduled RAF is not evidence of a draw (visibility may be pending).
      void frameCapture.waitForFrame(wait.signal).then(
        (frame) => {
          if (pendingFrame !== wait) return;
          pendingFrame = null;
          if (!canLook() || !flight.isReturning() || !rendererCurrent())
            return reset();
          if (cameraInput.hasOpenComment()) return;
          // A stale or fallback draw cannot release the clock. Wait for the
          // next ordinary draw of the same authored source and terminal pose.
          if (
            get().camera !== camera ||
            !frameCapture.isPresentedCameraSource(canvas, scope, frame) ||
            frame.elapsedSeconds !== heldTime ||
            !frame.sceneView.view_matrix.every(
              (value, i) => Math.abs(value - expected[i]!) < 1e-6,
            )
          )
            return;
          const restart = returnAt.current;
          reset();
          setPlaying(true, restart);
        },
        () => {
          if (pendingFrame === wait) pendingFrame = null;
        },
      );
    };

    // Playback and input-owner changes are authoritative before React commits.
    const stopCameraInput = cameraInput.observe((next, previous, eligible) => {
      playing = next.playing;
      elapsed = next.elapsed;
      if (!cameraInput.canStartFlight()) flight.clearKeys();
      if (flight.isActive() && cameraInput.hasOpenComment()) {
        finish();
        pendingFrame?.abort();
        pendingFrame = null;
        returnAt.current = undefined;
        flight.hold(camera.position, performance.now());
        look.begin(elapsed, camera.quaternion);
      }
      if (!eligible || (flight.isActive() && elapsed !== previous.elapsed))
        reset();
      else if (!cameraInput.canStartLook()) {
        finish();
        // Placement owns the displayed heading, including a partially returned look.
        if (cameraInput.hasOpenComment())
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
    view.addEventListener("pointerdown", claimKeyboard, true);
    view.addEventListener("keydown", keydown, true);
    view.addEventListener("keyup", keyup, true);
    doc.addEventListener("focusin", ignoreKeyboard);
    doc.addEventListener("visibilitychange", ignoreKeyboard);
    return () => {
      admission.current = null;
      resumeAfterDraw.current = null;
      keyboardAdmission.current = null;
      stopFlight();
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
      view.removeEventListener("pointerdown", claimKeyboard, true);
      view.removeEventListener("keydown", keydown, true);
      view.removeEventListener("keyup", keyup, true);
      doc.removeEventListener("focusin", ignoreKeyboard);
      doc.removeEventListener("visibilitychange", ignoreKeyboard);
      reset();
    };
  }, [
    allowed,
    camera,
    cameraInput,
    canvas,
    enabled,
    events,
    frameCapture,
    flight,
    connectDesktopCameraFlight,
    get,
    setPlaying,
    look,
    mobile,
    scope,
  ]);

  return function sampleDesktopLook(
    elapsed: number,
    authored: Quaternion,
    position: Vector3,
  ) {
    // Record the authored frame even when blocked; never present a look offset
    // without live admission. A new contact may start once admission returns.
    if (!admission.current?.()) {
      look.reset();
      flight.reset();
    }
    if (flight.isActive() && !keyboardAdmission.current?.()) flight.clearKeys();
    const now = performance.now();
    if (flight.isReturning()) {
      // Legacy wheel travel overrides progress. Return to the authored
      // seconds sample, never the manual touchRoute override.
      const targetTime = returnAt.current?.elapsed ?? elapsed;
      const target = returnTimeline.poseAt(targetTime);
      const sample = flight.sample(
        now,
        target?.quaternion ??
          returnTimeline.nativeRotationAt(targetTime, position) ??
          authored,
        target?.position ?? position,
      );
      if (sample.complete)
        resumeAfterDraw.current?.(sample.position, sample.orientation);
      return sample;
    }
    const orientation = look.sample(now, elapsed, authored);
    if (flight.isActive())
      return flight.sample(now, orientation ?? authored, position);
    return orientation ? { orientation } : null;
  };
}
