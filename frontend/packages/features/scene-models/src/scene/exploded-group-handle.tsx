"use client";

import { useFrame, useThree } from "@react-three/fiber";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { useEffectEvent, useLayoutEffect, useRef } from "react";
import { Vector2, Vector3 } from "three";
import { bindExplodedPointer } from "./bind-exploded-pointer";
import { createExplodedDrag } from "./create-exploded-drag";
import { explodedHandlePoint } from "./exploded-handle-point";
import styles from "./exploded-group-handle.module.css";
import { suppressExplodedPointerTail } from "./suppress-exploded-pointer-tail";

const REVEAL_RADIUS_PX = 44;

export interface ExplodedGroupPose {
  offset: Vector2;
  dragging: boolean;
}

interface ExplodedPointerGesture {
  drag: ReturnType<typeof createExplodedDrag>;
  offset: Vector2;
  mappingMatches: (rect: DOMRectReadOnly) => boolean;
  cancel?: () => void;
}

export function ExplodedGroupHandle({
  center,
  offset,
  onPose,
}: {
  center: Vector3;
  offset: Vector2 | null;
  onPose: (pose: ExplodedGroupPose | null) => void;
}) {
  const camera = useThree((state) => state.camera);
  const canvas = useThree((state) => state.gl.domElement);
  const { events, orbitCamera } = useViewportServices();
  const overlay = useRef<HTMLDivElement>(null);
  const handle = useRef<HTMLButtonElement>(null);
  const reset = useRef<HTMLButtonElement>(null);
  const pointer = useRef<Vector2 | null>(null);
  const gesture = useRef<ExplodedPointerGesture | null>(null);
  const readPose = useEffectEvent(() => ({ center, offset, onPose }));

  useLayoutEffect(() => {
    const host = canvas.parentElement;
    if (!host) return;
    const viewportRect = () => host.getBoundingClientRect();
    const doc = canvas.ownerDocument;
    const view = doc.defaultView!;
    // Keep HTML alongside the canvas, out of the renderer's input/raycast tree.
    const layer = doc.createElement("div");
    layer.className = styles.overlay;
    layer.setAttribute("data-recording-editor-overlay", "");
    const knob = doc.createElement("button");
    knob.type = "button";
    knob.className = styles.handle;
    knob.title = "Drag to spread parts";
    knob.setAttribute("aria-label", "Drag to explode group");
    const collapse = doc.createElement("button");
    collapse.type = "button";
    collapse.className = styles.reset;
    collapse.title = "Reset exploded view";
    collapse.setAttribute("aria-label", collapse.title);
    layer.append(collapse, knob);
    host.append(layer);
    overlay.current = layer;
    handle.current = knob;
    reset.current = collapse;
    function track(event: PointerEvent) {
      pointer.current =
        event.pointerType === "touch"
          ? null
          : new Vector2(event.clientX, event.clientY);
    }
    function clear() {
      pointer.current = null;
    }
    function stop(event: Event) {
      event.stopPropagation();
    }
    function begin(event: PointerEvent) {
      stop(event);
      if (
        event.pointerType === "touch" ||
        event.button !== 0 ||
        !event.isPrimary ||
        gesture.current
      )
        return;
      event.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const viewport = viewportRect();
      if (!rect.width || !rect.height) return;
      try {
        knob.setPointerCapture(event.pointerId);
      } catch {
        // The pointer is no longer available. Leave automatic framing alone.
      }
      if (!knob.hasPointerCapture(event.pointerId)) {
        suppressExplodedPointerTail(view, event.pointerId, false);
        return;
      }
      // Initial asset framing shares this viewport-local owner with explicit
      // camera positioning. Claim it before sampling the drag plane.
      orbitCamera.takeOwnership();
      events.emit("stopOrbitInertia", undefined);
      function ndc({ clientX, clientY }: PointerEvent) {
        return new Vector2(
          (2 * (clientX - rect.left)) / rect.width - 1,
          1 - (2 * (clientY - rect.top)) / rect.height,
        );
      }
      const previous = readPose();
      const initial = previous.offset ?? new Vector2();
      camera.updateWorldMatrix(true, false);
      const projection = camera.projectionMatrix.clone();
      const pose = camera.matrixWorld.toArray();
      function sameRect(a: DOMRectReadOnly, b: DOMRectReadOnly) {
        return (
          a.left === b.left &&
          a.top === b.top &&
          a.width === b.width &&
          a.height === b.height
        );
      }
      function mappingMatches(next: DOMRectReadOnly) {
        // The canvas can keep its old inline size until R3F applies the
        // container resize. Its measured parent changes synchronously.
        if (
          !sameRect(rect, next) ||
          !sameRect(viewport, viewportRect()) ||
          !camera.projectionMatrix.equals(projection)
        )
          return false;
        camera.updateWorldMatrix(true, false);
        // OrbitControls can recompute the same pose with floating-point noise.
        return camera.matrixWorld.elements.every(
          (value, i) =>
            Math.abs(value - pose[i]) <=
            32 * Number.EPSILON * Math.max(1, Math.abs(pose[i])),
        );
      }
      const anchor = explodedHandlePoint(
        camera,
        previous.center,
        initial,
        new Vector3(),
      );
      const drag = createExplodedDrag(
        camera,
        previous.center,
        anchor,
        ndc(event),
      );
      const current: ExplodedPointerGesture = {
        drag,
        offset: initial,
        mappingMatches,
      };
      gesture.current = current;
      layer.setAttribute("data-dragging", "true");
      previous.onPose({
        offset: initial,
        dragging: true,
      });
      let x = event.clientX;
      let y = event.clientY;
      current.cancel = bindExplodedPointer(
        knob,
        event,
        (next) => {
          track(next);
          // Pointermove/up can arrive as soon as layout changes, before a
          // renderer resize or frame callback. Check even on a stationary up.
          if (!mappingMatches(canvas.getBoundingClientRect())) return false;
          if (next.clientX === x && next.clientY === y) return true;
          x = next.clientX;
          y = next.clientY;
          const sample = drag.sample(ndc(next));
          if (!sample) return true;
          current.offset = sample;
          previous.onPose({
            offset: sample,
            dragging: true,
          });
          return true;
        },
        (commit) => {
          gesture.current = null;
          layer.removeAttribute("data-dragging");
          const sample = commit ? current.offset : initial;
          previous.onPose(
            sample.lengthSq() === 0
              ? null
              : { offset: sample, dragging: false },
          );
        },
      );
    }
    function collapseGroup(event: Event) {
      stop(event);
      readPose().onPose(null);
    }
    knob.addEventListener("pointerdown", begin);
    collapse.addEventListener("pointerdown", stop);
    collapse.addEventListener("click", collapseGroup);
    for (const button of [knob, collapse]) {
      button.addEventListener("click", stop);
      button.addEventListener("dblclick", stop);
      button.addEventListener("contextmenu", stop);
    }
    view.addEventListener("pointermove", track, true);
    view.addEventListener("blur", clear);
    return () => {
      gesture.current?.cancel?.();
      layer.remove();
      overlay.current = null;
      handle.current = null;
      reset.current = null;
      clear();
      view.removeEventListener("pointermove", track, true);
      view.removeEventListener("blur", clear);
    };
  }, [camera, canvas, events, orbitCamera]);

  useFrame(() => {
    if (!overlay.current || !handle.current || !reset.current) return;
    const rect = canvas.getBoundingClientRect();
    const active = gesture.current;
    if (active && !active.mappingMatches(rect)) {
      // Reuse the overlay's frame measurement to catch both resizing and
      // position-only layout shifts even while the captured pointer is still.
      active.cancel?.();
      return;
    }
    if (!active) camera.updateWorldMatrix(true, false);
    const origin = overlay.current.getBoundingClientRect();
    const world = active
      ? active.drag.worldPoint(active.offset, new Vector3())
      : explodedHandlePoint(camera, center, offset, new Vector3());
    function position(button: HTMLButtonElement, point: Vector3) {
      const inFront =
        point.clone().applyMatrix4(camera.matrixWorldInverse).z < 0;
      const projected = point.clone().project(camera);
      const x = ((projected.x + 1) * rect.width) / 2 + rect.left;
      const y = ((1 - projected.y) * rect.height) / 2 + rect.top;
      if (!Number.isFinite(x) || !Number.isFinite(y))
        return { visible: false, near: false };
      button.style.left = `${x - origin.left}px`;
      button.style.top = `${y - origin.top}px`;
      return {
        visible:
          inFront && Math.abs(projected.x) <= 1 && Math.abs(projected.y) <= 1,
        near:
          !!pointer.current &&
          Math.hypot(pointer.current.x - x, pointer.current.y - y) <=
            REVEAL_RADIUS_PX,
      };
    }
    const hotspot = position(handle.current, world);
    const pivot = position(reset.current, center);
    const expanded = !!offset?.lengthSq();
    // Keep an expanded handle available for a continuous re-grab. If it is
    // offscreen, the center still offers a way to collapse the presentation.
    handle.current.style.visibility =
      active || (hotspot.visible && (hotspot.near || expanded))
        ? "visible"
        : "hidden";
    reset.current.style.visibility =
      !active && expanded && pivot.visible && (pivot.near || !hotspot.visible)
        ? "visible"
        : "hidden";
  });

  return null;
}
