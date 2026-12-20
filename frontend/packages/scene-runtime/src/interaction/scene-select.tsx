"use client";
import {
  configureInteractiveRaycasterLayers,
  CLICKABLE,
  SELECTABLE,
} from "@camera-path/render-pipeline";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { POINTER_BUTTON } from "@camera-path/ui-kit/constants";
import { useThree } from "@react-three/fiber";
import { useLayoutEffect, useEffectEvent } from "react";
import { Raycaster } from "three";
import { MOBILE_LONG_PRESS_MS, SELECT_CLICK_MAX_DISTANCE } from "./constants";
import { findInteractiveSceneObject } from "./find-interactive-scene-object";
import { raycastSceneAtPointer } from "./raycast-scene-at-pointer";
import type {
  CanvasCssPoint,
  CanvasSelectionHit,
  CanvasSelectionPort,
} from "../viewport/viewport-canvas-selection";

export function SceneSelect({
  enabled,
  onSelect,
  onActivate,
  connect,
}: {
  enabled: boolean;
  onSelect: (id: string | null) => void;
  onActivate?: (id: string) => void;
  connect?: (port: CanvasSelectionPort) => () => void;
}) {
  const mobile = useMobileScene();
  const get = useThree((state) => state.get);
  const canvas = useThree((state) => state.gl.domElement);
  const notify = useEffectEvent(onSelect);
  const activate = useEffectEvent((id: string) => onActivate?.(id));
  useLayoutEffect(() => {
    if (!enabled) return;
    const raycaster = new Raycaster();
    configureInteractiveRaycasterLayers(raycaster);
    let active = true;
    function pick(
      rect: DOMRect,
      point: Pick<PointerEvent, "clientX" | "clientY">,
    ): CanvasSelectionHit | null {
      const object = findInteractiveSceneObject(
        raycastSceneAtPointer(raycaster, get(), rect, point),
        [CLICKABLE, SELECTABLE],
      );
      if (!object) return null;
      return {
        kind: object.layers.isEnabled(CLICKABLE) ? "clickable" : "selectable",
        id: object.userData.sceneObjectID,
      };
    }
    function apply(hit: CanvasSelectionHit | null) {
      if (hit?.kind === "clickable") activate(hit.id);
      else notify(hit?.id ?? null);
    }
    function pickCanvasPoint(point: CanvasCssPoint) {
      if (!active) throw new Error("This scene picker is no longer active.");
      if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y))
        throw new TypeError("Expected finite canvas CSS coordinates.");
      const rect = canvas.getBoundingClientRect();
      if (
        point.x < 0 ||
        point.x >= rect.width ||
        point.y < 0 ||
        point.y >= rect.height
      )
        return;
      const clientX = rect.left + point.x;
      const clientY = rect.top + point.y;
      if (canvas.ownerDocument.elementFromPoint(clientX, clientY) !== canvas)
        return;
      return pick(rect, { clientX, clientY });
    }
    const disconnect = connect?.({
      pick: (point) => pickCanvasPoint(point) ?? null,
      selectAt(point, authorizeActivation) {
        const hit = pickCanvasPoint(point);
        if (hit === undefined) return null;
        if (hit?.kind === "clickable") authorizeActivation();
        apply(hit);
        return hit;
      },
      clear() {
        if (!active) throw new Error("This scene picker is no longer active.");
        apply(null);
      },
    });
    const pointers = new Set<number>();
    let start: PointerEvent | null = null;
    function cancel() {
      start = null;
      pointers.clear();
    }
    function down(event: PointerEvent) {
      pointers.add(event.pointerId);
      start =
        pointers.size === 1 &&
        event.isPrimary &&
        event.button === POINTER_BUTTON.primary
          ? event
          : null;
    }
    function move(event: PointerEvent) {
      if (start?.pointerId !== event.pointerId) return;
      if (
        Math.hypot(
          event.clientX - start.clientX,
          event.clientY - start.clientY,
        ) > SELECT_CLICK_MAX_DISTANCE
      )
        start = null;
    }
    function up(event: PointerEvent) {
      const origin = start;
      pointers.delete(event.pointerId);
      if (origin?.pointerId !== event.pointerId) return;
      start = null;
      const rect = canvas.getBoundingClientRect();
      if (
        event.button !== POINTER_BUTTON.primary ||
        (mobile &&
          origin.pointerType === "touch" &&
          event.timeStamp - origin.timeStamp >= MOBILE_LONG_PRESS_MS) ||
        Math.hypot(
          event.clientX - origin.clientX,
          event.clientY - origin.clientY,
        ) > SELECT_CLICK_MAX_DISTANCE ||
        event.clientX < rect.left ||
        event.clientX > rect.right ||
        event.clientY < rect.top ||
        event.clientY > rect.bottom
      )
        return;
      apply(pick(rect, event));
    }
    const target = canvas.ownerDocument.defaultView!;
    canvas.addEventListener("pointerdown", down, true);
    target.addEventListener("pointermove", move, true);
    target.addEventListener("pointerup", up, true);
    target.addEventListener("pointercancel", cancel, true);
    target.addEventListener("blur", cancel);
    return () => {
      active = false;
      disconnect?.();
      canvas.removeEventListener("pointerdown", down, true);
      target.removeEventListener("pointermove", move, true);
      target.removeEventListener("pointerup", up, true);
      target.removeEventListener("pointercancel", cancel, true);
      target.removeEventListener("blur", cancel);
      cancel();
    };
  }, [canvas, connect, enabled, get, mobile]);
  return null;
}
