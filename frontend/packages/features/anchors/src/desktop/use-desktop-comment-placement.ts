"use client";

import type { SceneSurfaceHit } from "@camera-path/scene-runtime/surface";
import { useSceneEvent } from "@camera-path/scene-runtime/viewport/use-scene-event";
import type { DesktopCommentSelection } from "@camera-path/types/editor-state";
import { usePointerTap } from "@camera-path/ui-kit/lib/use-pointer-tap";
import { useThree } from "@react-three/fiber";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { getAnchorToolModifier } from "../lib/get-anchor-tool-modifier";

type Surface = Extract<DesktopCommentSelection, { kind: "surface" }>["hit"];

export function useDesktopCommentPlacement(
  enabled: boolean,
  select: (selection: DesktopCommentSelection) => void,
) {
  const canvas = useThree((state) => state.gl.domElement);
  const updateHover = useThree((state) => state.events.update);
  const overCanvas = useRef(false);
  const [preview, setPreview] = useState<Surface | null>(null);
  const [wasEnabled, setWasEnabled] = useState(enabled);
  if (wasEnabled !== enabled) {
    setWasEnabled(enabled);
    setPreview(null);
  }
  const tap = usePointerTap<Surface>({
    onTap: (hit) => select({ kind: "surface", hit }),
  });

  function clear() {
    tap.cancel();
    setPreview(null);
  }
  const reset = useEffectEvent(clear);
  const clearTap = useEffectEvent(tap.cancel);
  const replayHover = useEffectEvent(() => {
    if (overCanvas.current) updateHover?.();
  });

  useEffect(() => {
    const view = canvas.ownerDocument.defaultView!;
    function track(event: PointerEvent) {
      overCanvas.current =
        event.target === canvas &&
        event.pointerType !== "touch" &&
        event.buttons === 0;
    }
    function leave() {
      overCanvas.current = false;
      reset();
    }
    view.addEventListener("pointermove", track, true);
    // Canvas R3F listeners receive pointerup first; a missed release must still disarm.
    view.addEventListener("pointerup", clearTap);
    view.addEventListener("pointercancel", leave);
    view.addEventListener("blur", leave);
    canvas.addEventListener("pointerleave", leave);
    canvas.addEventListener("lostpointercapture", clearTap);
    return () => {
      view.removeEventListener("pointermove", track, true);
      view.removeEventListener("pointerup", clearTap);
      view.removeEventListener("pointercancel", leave);
      view.removeEventListener("blur", leave);
      canvas.removeEventListener("pointerleave", leave);
      canvas.removeEventListener("lostpointercapture", clearTap);
    };
  }, [canvas]);

  useEffect(() => {
    if (enabled) {
      // Models register their surface handlers when the shortcut is armed. Replay
      // the last scene move so stationary Shift-hover gets a fresh surface hit.
      const frame = requestAnimationFrame(() => replayHover());
      return () => cancelAnimationFrame(frame);
    }
    clearTap();
  }, [enabled]);

  function accepts(event: PointerEvent) {
    return (
      enabled &&
      event.target === canvas &&
      event.isPrimary &&
      (event.pointerType === "mouse" || event.pointerType === "pen") &&
      !getAnchorToolModifier(event).pressed
    );
  }

  function sample(hit: SceneSurfaceHit): Surface | null {
    const normal = hit.resolveSurfaceNormal
      ? hit.resolveSurfaceNormal()
      : hit.normal;
    return normal ? { position: hit.position, normal } : null;
  }

  useSceneEvent("surfacePointerMove", ({ hit, event: { nativeEvent } }) => {
    if (!accepts(nativeEvent)) {
      clear();
      return;
    }
    if (nativeEvent.buttons) {
      setPreview(null);
      // Use the existing hit only for distance tracking; resolve the release hit
      // below, not an earlier point that happened to be under the cursor.
      tap.handlePointerMove(hit, nativeEvent);
    } else {
      tap.cancel();
      setPreview(sample(hit));
    }
  });
  useSceneEvent("surfacePointerDown", ({ hit, event: { nativeEvent } }) => {
    clear();
    if (
      !accepts(nativeEvent) ||
      !nativeEvent.shiftKey ||
      nativeEvent.button !== 0
    )
      return;
    const surface = sample(hit);
    if (surface) tap.handlePointerDown(surface, nativeEvent);
  });
  useSceneEvent("surfacePointerUp", ({ hit, event: { nativeEvent } }) => {
    if (
      accepts(nativeEvent) &&
      nativeEvent.shiftKey &&
      nativeEvent.button === 0
    ) {
      const surface = sample(hit);
      if (surface) {
        tap.handlePointerMove(surface, nativeEvent);
        tap.handlePointerUp(nativeEvent);
      }
    }
    clear();
  });
  useSceneEvent("surfacePointerOut", clear);
  useSceneEvent("surfacePointerCancel", clear);
  return enabled ? preview : null;
}
