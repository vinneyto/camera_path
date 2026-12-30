"use client";

import { useSetActiveEditorTool } from "@camera-path/actions";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import {
  useCameraState,
  useEditorTool,
  usePlaybackState,
} from "@camera-path/store";
import { useEffect, useEffectEvent, useRef } from "react";
import { getAnchorToolModifier } from "../lib/get-anchor-tool-modifier";

export function useCommentPlacementShortcut(canvas: HTMLCanvasElement) {
  const { cameraMode } = useCameraState();
  const { activeTool } = useEditorTool();
  const { playing } = usePlaybackState();
  const mobile = useMobileScene();
  const setActiveTool = useSetActiveEditorTool();
  const desktop = !mobile && !playing && cameraMode === "orbit";
  const overCanvas = useRef(false);
  const cancelled = useRef(false);

  const keydown = useEffectEvent((event: KeyboardEvent) => {
    const modifier = getAnchorToolModifier(event);
    if (event.key === "Escape") {
      if (event.defaultPrevented || event.repeat || event.isComposing) return;
      cancelled.current = modifier.pressed;
      if (activeTool !== null) {
        event.preventDefault();
        setActiveTool(null);
      }
      return;
    }
    if (event.key !== modifier.key || event.repeat) return;
    cancelled.current = false;
    // Hover, not retained textarea focus, can arm the scene. Do not consume
    // keyboard shortcuts in text fields (e.g. select all).
    if (
      !overCanvas.current &&
      event.target instanceof HTMLElement &&
      event.target.closest("input, textarea, select, [contenteditable]")
    )
      return;
    if (desktop && activeTool === null)
      setActiveTool("comment", { commentPlacementModifier: modifier.key });
  });

  const keyup = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== getAnchorToolModifier(event).key) return;
    cancelled.current = false;
    if (activeTool === "comment") setActiveTool(null);
  });

  const track = useEffectEvent((event: PointerEvent) => {
    const pointer =
      event.isPrimary &&
      (event.pointerType === "mouse" || event.pointerType === "pen");
    if (!pointer) return;
    overCanvas.current = event.target === canvas;
    const modifier = getAnchorToolModifier(event);
    if (!modifier.pressed) {
      cancelled.current = false;
      return;
    }
    if (
      desktop &&
      !cancelled.current &&
      activeTool === null &&
      overCanvas.current &&
      event.buttons === 0
    )
      setActiveTool("comment", { commentPlacementModifier: modifier.key });
  });

  useEffect(() => {
    if (!desktop && activeTool === "comment") setActiveTool(null);
  }, [activeTool, desktop, setActiveTool]);

  useEffect(() => {
    const view = canvas.ownerDocument.defaultView!;
    function leave() {
      overCanvas.current = false;
    }
    function blur() {
      leave();
      cancelled.current = true;
      setActiveTool(null);
    }
    view.addEventListener("pointermove", track, true);
    view.addEventListener("pointercancel", leave);
    view.addEventListener("keydown", keydown);
    view.addEventListener("keyup", keyup);
    view.addEventListener("blur", blur);
    canvas.addEventListener("pointerleave", leave);
    return () => {
      view.removeEventListener("pointermove", track, true);
      view.removeEventListener("pointercancel", leave);
      view.removeEventListener("keydown", keydown);
      view.removeEventListener("keyup", keyup);
      view.removeEventListener("blur", blur);
      canvas.removeEventListener("pointerleave", leave);
      setActiveTool(null);
    };
  }, [canvas, setActiveTool]);
}
