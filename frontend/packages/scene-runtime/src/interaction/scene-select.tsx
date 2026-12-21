"use client";
import {
  configureInteractiveRaycasterLayers,
  CLICKABLE,
  SELECTABLE,
} from "@camera-path/render-pipeline";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { useOptionalEditorStoreApi } from "@camera-path/store/store-provider";
import { POINTER_BUTTON } from "@camera-path/ui-kit/constants";
import { useThree } from "@react-three/fiber";
import { useEffect, useEffectEvent } from "react";
import { Raycaster } from "three";
import { MOBILE_LONG_PRESS_MS, SELECT_CLICK_MAX_DISTANCE } from "./constants";
import { findInteractiveSceneObject } from "./find-interactive-scene-object";
import { raycastSceneAtPointer } from "./raycast-scene-at-pointer";

export function SceneSelect({
  enabled,
  onSelect,
  onActivate,
}: {
  enabled: boolean;
  onSelect: (id: string | null) => void;
  onActivate?: (id: string) => void;
}) {
  const mobile = useMobileScene();
  const get = useThree((state) => state.get);
  const canvas = useThree((state) => state.gl.domElement);
  const editor = useOptionalEditorStoreApi();
  const notify = useEffectEvent(onSelect);
  const activate = useEffectEvent((id: string) => onActivate?.(id));
  useEffect(() => {
    if (!enabled) return;
    const raycaster = new Raycaster();
    configureInteractiveRaycasterLayers(raycaster);
    const pointers = new Set<number>();
    let start: PointerEvent | null = null;
    let epoch: number | undefined;
    function cancel() {
      start = null;
      pointers.clear();
    }
    function down(event: PointerEvent) {
      const state = editor?.getState();
      if (state?.sceneReview) return cancel();
      epoch = state?.sceneWriteEpoch;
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
      if (state?.sceneReview || state?.sceneWriteEpoch !== epoch) return;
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
      const object = findInteractiveSceneObject(
        raycastSceneAtPointer(raycaster, get(), rect, event),
        [CLICKABLE, SELECTABLE],
      );
      if (object?.layers.isEnabled(CLICKABLE)) {
        activate(object.userData.sceneObjectID);
        return;
      }
      notify(object?.userData.sceneObjectID ?? null);
    }
    const target = canvas.ownerDocument.defaultView!;
    canvas.addEventListener("pointerdown", down, true);
    target.addEventListener("pointermove", move, true);
    target.addEventListener("pointerup", up, true);
    target.addEventListener("pointercancel", cancel, true);
    target.addEventListener("blur", cancel);
    return () => {
      canvas.removeEventListener("pointerdown", down, true);
      target.removeEventListener("pointermove", move, true);
      target.removeEventListener("pointerup", up, true);
      target.removeEventListener("pointercancel", cancel, true);
      target.removeEventListener("blur", cancel);
      cancel();
    };
  }, [canvas, enabled, get, mobile, editor]);
  return null;
}
