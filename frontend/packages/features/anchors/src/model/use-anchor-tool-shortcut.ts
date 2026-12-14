"use client";
import {
  useCameraState,
  useEditorTool,
  usePlaybackState,
} from "@camera-path/store";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";

import { useEffect, useEffectEvent, useRef } from "react";

import { useSetActiveEditorTool } from "@camera-path/actions";
import { getAnchorToolModifier } from "@camera-path/feature-anchors/lib/get-anchor-tool-modifier";

export function useAnchorToolShortcut(canvas?: HTMLCanvasElement) {
  const { cameraMode } = useCameraState();
  const { activeTool } = useEditorTool();
  const { playing } = usePlaybackState();
  const mobile = useMobileScene();
  const setActiveTool = useSetActiveEditorTool();
  const desktopPlacement = !mobile && !playing && cameraMode === "orbit";
  const overCanvas = useRef(false);

  const handleKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.key === "Escape") {
      setActiveTool(null);
      return;
    }
    // Hover, not retained textarea focus, determines whether the desktop scene
    // can use the modifier. Never consume the browser's keyboard event.
    if (
      !mobile &&
      !overCanvas.current &&
      event.target instanceof HTMLElement &&
      event.target.closest("input, textarea, select, [contenteditable]")
    )
      return;
    const modifier = getAnchorToolModifier(event);
    if (
      cameraMode === "orbit" &&
      event.key === modifier.key &&
      activeTool !== "anchor-height" &&
      activeTool !== "cloud"
    )
      setActiveTool("anchor");
    else if (
      desktopPlacement &&
      activeTool === null &&
      event.key === "Shift" &&
      !modifier.pressed &&
      !event.repeat
    )
      setActiveTool("comment");
  });

  const handleKeyUp = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.key === getAnchorToolModifier(event).key &&
      activeTool === "anchor"
    )
      setActiveTool(desktopPlacement && event.shiftKey ? "comment" : null);
    if (event.key === "Shift" && !event.shiftKey && activeTool === "comment")
      setActiveTool(null);
  });

  useEffect(() => {
    if (!desktopPlacement && activeTool === "comment") setActiveTool(null);
  }, [activeTool, desktopPlacement, setActiveTool]);

  useEffect(() => {
    if (mobile || !canvas) return;
    const view = canvas.ownerDocument.defaultView!;
    function track(event: PointerEvent) {
      overCanvas.current =
        event.target === canvas &&
        event.isPrimary &&
        (event.pointerType === "mouse" || event.pointerType === "pen");
    }
    function leave() {
      overCanvas.current = false;
    }
    view.addEventListener("pointermove", track, true);
    view.addEventListener("pointercancel", leave);
    view.addEventListener("blur", leave);
    canvas.addEventListener("pointerleave", leave);
    return () => {
      view.removeEventListener("pointermove", track, true);
      view.removeEventListener("pointercancel", leave);
      view.removeEventListener("blur", leave);
      canvas.removeEventListener("pointerleave", leave);
      leave();
    };
  }, [canvas, mobile]);

  useEffect(() => {
    function handleBlur() {
      setActiveTool(null);
    }
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    window.addEventListener("blur", handleBlur);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
      window.removeEventListener("blur", handleBlur);
      // The host may already be releasing the project scope.
      void setActiveTool(null);
    };
  }, [setActiveTool]);
}
