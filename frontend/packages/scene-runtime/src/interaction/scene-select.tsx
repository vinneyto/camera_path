"use client";
import {
  configureInteractiveRaycasterLayers,
  CLICKABLE,
  readViewportPickPresentation,
  SELECTABLE,
} from "@camera-path/render-pipeline";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { useOptionalEditorStoreApi } from "@camera-path/store/store-provider";
import { POINTER_BUTTON } from "@camera-path/ui-kit/constants";
import { useThree } from "@react-three/fiber";
import { useLayoutEffect, useEffectEvent } from "react";
import { Raycaster } from "three";
import { MOBILE_LONG_PRESS_MS, SELECT_CLICK_MAX_DISTANCE } from "./constants";
import { findInteractiveSceneObject } from "./find-interactive-scene-object";
import { raycastSceneAtPointer } from "./raycast-scene-at-pointer";
import { canvasPointToClient } from "./canvas-point-to-client";
import type {
  CanvasCssPoint,
  CanvasSelectionHit,
  CanvasSelectionPort,
} from "../viewport/viewport-canvas-selection";

export function SceneSelect({
  enabled,
  onSelect,
  onActivate,
  onOpenSelection,
  connect,
}: {
  enabled: boolean;
  onSelect: (id: string | null) => void;
  onActivate?: (id: string) => void;
  onOpenSelection?: (id: string) => void;
  connect?: (port: CanvasSelectionPort) => () => void;
}) {
  const mobile = useMobileScene();
  const get = useThree((state) => state.get);
  const canvas = useThree((state) => state.gl.domElement);
  const editor = useOptionalEditorStoreApi();
  const notify = useEffectEvent(onSelect);
  const activate = useEffectEvent((id: string) => onActivate?.(id));
  const openSelection = useEffectEvent((id: string) => onOpenSelection?.(id));
  useLayoutEffect(() => {
    if (!enabled) return;
    const raycaster = new Raycaster();
    configureInteractiveRaycasterLayers(raycaster);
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
        id: object.userData.sceneSelectionId ?? object.userData.sceneObjectID,
      };
    }
    function apply(hit: CanvasSelectionHit | null) {
      if (hit?.kind === "clickable") activate(hit.id);
      else notify(hit?.id ?? null);
    }
    let disconnect: (() => void) | undefined;
    function connectPicker() {
      disconnect?.();
      const state = editor?.getState();
      const epoch = state?.sceneWriteEpoch;
      const groupPath = state?.sceneInteraction.groupPath;
      if (!connect || state?.sceneReview) return;
      let active = true;
      function assertPicker() {
        const current = editor?.getState();
        if (
          !active ||
          current?.sceneReview ||
          current?.sceneWriteEpoch !== epoch ||
          current?.sceneInteraction.groupPath !== groupPath
        )
          throw new Error("This scene picker is no longer active.");
      }
      function pickCanvasPoint(point: CanvasCssPoint) {
        assertPicker();
        const client = canvasPointToClient(canvas, point);
        if (client) return pick(client.rect, client);
      }
      const release = connect({
        pick: (point) => pickCanvasPoint(point) ?? null,
        selectAt(point, authorizeActivation) {
          const hit = pickCanvasPoint(point);
          if (hit === undefined) return null;
          if (hit?.kind === "clickable") authorizeActivation();
          assertPicker();
          apply(hit);
          return hit;
        },
        clear() {
          assertPicker();
          apply(null);
        },
      });
      disconnect = () => {
        active = false;
        disconnect = undefined;
        release();
      };
    }
    connectPicker();
    const stopReview = editor?.subscribe((state, previous) => {
      // Rotate the imperative port without interrupting fresh native taps.
      if (
        state.sceneWriteEpoch !== previous.sceneWriteEpoch ||
        state.sceneInteraction.groupPath !== previous.sceneInteraction.groupPath
      )
        connectPicker();
    });
    const pointers = new Set<number>();
    let start: PointerEvent | null = null;
    let epoch: number | undefined;
    let path: readonly string[] | undefined;
    let presentedEpoch: object | undefined;
    let lastTap: CanvasSelectionHit | null = null;
    function cancel() {
      start = null;
      pointers.clear();
      lastTap = null;
    }
    function down(event: PointerEvent) {
      lastTap = null;
      const state = editor?.getState();
      if (state?.sceneReview) return cancel();
      const presentation = readViewportPickPresentation(get().scene);
      if (presentation && !presentation.isCurrent()) return cancel();
      presentedEpoch = presentation?.epoch;
      epoch = state?.sceneWriteEpoch;
      path = state?.sceneInteraction.groupPath;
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
      const state = editor?.getState();
      const presentation = readViewportPickPresentation(get().scene);
      if (
        state?.sceneReview ||
        presentation?.epoch !== presentedEpoch ||
        presentation?.isCurrent() === false ||
        state?.sceneWriteEpoch !== epoch ||
        state?.sceneInteraction.groupPath !== path
      )
        return;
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
      lastTap = pick(rect, event);
      apply(lastTap);
    }
    function doubleClick(event: MouseEvent) {
      const state = editor?.getState();
      if (
        state?.sceneReview ||
        state?.sceneWriteEpoch !== epoch ||
        state?.sceneInteraction.groupPath !== path ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey
      )
        return;
      const hit = lastTap;
      lastTap = null;
      if (hit?.kind === "selectable") openSelection(hit.id);
    }
    const target = canvas.ownerDocument.defaultView!;
    canvas.addEventListener("pointerdown", down, true);
    canvas.addEventListener("dblclick", doubleClick);
    target.addEventListener("pointermove", move, true);
    target.addEventListener("pointerup", up, true);
    target.addEventListener("pointercancel", cancel, true);
    target.addEventListener("blur", cancel);
    return () => {
      stopReview?.();
      disconnect?.();
      canvas.removeEventListener("pointerdown", down, true);
      canvas.removeEventListener("dblclick", doubleClick);
      target.removeEventListener("pointermove", move, true);
      target.removeEventListener("pointerup", up, true);
      target.removeEventListener("pointercancel", cancel, true);
      target.removeEventListener("blur", cancel);
      cancel();
    };
  }, [canvas, connect, enabled, get, mobile, editor]);
  return null;
}
