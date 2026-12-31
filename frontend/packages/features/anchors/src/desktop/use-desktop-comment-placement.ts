"use client";

import type { SceneSurfaceHit } from "@camera-path/scene-runtime/surface";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { useSceneEvent } from "@camera-path/scene-runtime/viewport/use-scene-event";
import type { DesktopCommentSelection } from "@camera-path/types/editor-state";
import { usePointerTap } from "@camera-path/ui-kit/lib/use-pointer-tap";
import { useOnSceneWriteRetirement } from "@camera-path/actions/use-on-scene-write-retirement";
import { useSceneWriteGuard } from "@camera-path/actions/use-scene-write-guard";
import { useCameraState } from "@camera-path/store";
import { useEditorActions } from "@camera-path/actions";
import { addAfterEffect, useThree, type RootState } from "@react-three/fiber";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Matrix4 } from "three";
import { getAnchorToolModifier } from "../lib/get-anchor-tool-modifier";
import { createDesktopCommentCursor } from "./create-desktop-comment-cursor";

type SurfacePreview = Pick<SceneSurfaceHit, "position" | "normal">;

export function useDesktopCommentPlacement(
  enabled: boolean,
  select: (selection: DesktopCommentSelection) => void,
) {
  const { frameCapture } = useViewportServices();
  const { cameraMode } = useCameraState();
  const canvas = useThree((state) => state.gl.domElement);
  const allowed = useSceneWriteGuard();
  const { captureCommentSurface, capturePausedCameraCommentContact } =
    useEditorActions();
  const ownsFrame =
    useRef<ReturnType<typeof capturePausedCameraCommentContact>>(undefined);
  const ownsHit = useRef<() => boolean>(undefined);
  const camera = useThree((state) => state.camera);
  const size = useThree((state) => state.size);
  const movePointer = useThree((state) => state.events.handlers?.onPointerMove);
  const idlePointer = useRef<PointerEvent | null>(null);
  const lastPointer = useRef<PointerEvent | null>(null);
  const syncCursor = useRef<(() => void) | null>(null);
  const replaying = useRef(false);
  const sampledView = useRef<{
    pointer: PointerEvent;
    world: Matrix4;
    projection: Matrix4;
    size: RootState["size"];
  } | null>(null);
  const [preview, setPreview] = useState<SurfacePreview | null>(null);
  const downHit = useRef<SceneSurfaceHit | null>(null);
  const [wasEnabled, setWasEnabled] = useState(enabled);
  if (wasEnabled !== enabled) {
    setWasEnabled(enabled);
    setPreview(null);
  }
  const tap = usePointerTap<SceneSurfaceHit>({
    onTap: (hit) => {
      if (!ownsHit.current?.() || !ownsFrame.current?.(hit.placementFrame))
        return;
      const placement = hit.groupCommentPlacement;
      const down = downHit.current;
      if (
        cameraMode === "trajectory" &&
        (!down ||
          down.sceneObjectId !== hit.sceneObjectId ||
          down.commentPreview?.placementId !==
            hit.commentPreview?.placementId ||
          down.commentPreview?.presentation !==
            hit.commentPreview?.presentation ||
          down.placementRevision !== hit.placementRevision ||
          !down.placementFrame ||
          !frameCapture.matchesCommentPlacementView(down.placementFrame))
      )
        return;
      if (placement || down?.groupCommentPlacement) {
        if (
          !placement?.isCurrent() ||
          !down?.groupCommentPlacement?.isCurrent() ||
          hit.sceneObjectId !== down.sceneObjectId
        )
          return;
      }
      if (hit.placementFrame)
        frameCapture.retainCommentPlacement(
          hit.placementFrame,
          !!hit.commentPreview,
        );
      select({
        kind: "surface",
        ...(placement && {
          placementCurrent: placement.isWritable ?? placement.isCurrent,
        }),
        ...(hit.placementFrame && { placementFrame: hit.placementFrame }),
        ...(hit.placementRevision !== undefined && {
          placementRevision: hit.placementRevision,
        }),
        hit: {
          position: placement?.assembledPosition ?? hit.position,
          normal: normalAt(hit),
          sceneObjectId: hit.sceneObjectId ?? null,
          ...(hit.commentPreview && { preview: hit.commentPreview }),
        },
      });
    },
  });

  function clear() {
    tap.cancel();
    downHit.current = null;
    ownsHit.current = undefined;
    ownsFrame.current = undefined;
    setPreview(null);
  }
  useOnSceneWriteRetirement(clear);
  const reset = useEffectEvent(clear);
  const clearTap = useEffectEvent(tap.cancel);

  function rememberView(pointer: PointerEvent) {
    const snapshot = (sampledView.current ??= {
      pointer,
      world: new Matrix4(),
      projection: new Matrix4(),
      size,
    });
    snapshot.pointer = pointer;
    snapshot.world.copy(camera.matrixWorld);
    snapshot.projection.copy(camera.projectionMatrix);
    snapshot.size = size;
  }

  const recordPointerMove = useEffectEvent((pointer: PointerEvent) => {
    // R3F samples physical moves even if no surface handler receives the hit.
    if (enabled && movePointer) rememberView(pointer);
  });

  const refreshHover = useEffectEvent(() => {
    const pointer = idlePointer.current;
    if (!enabled || !pointer || !movePointer) return;
    const snapshot = sampledView.current;
    if (
      snapshot?.pointer === pointer &&
      snapshot.size === size &&
      snapshot.world.equals(camera.matrixWorld) &&
      snapshot.projection.equals(camera.projectionMatrix)
    )
      return;

    rememberView(pointer);
    // Keep the last real scene pointer, not events.update()'s last event (which
    // can be a wheel event). Replay through R3F without notifying DOM controls.
    replaying.current = true;
    try {
      movePointer(pointer);
    } finally {
      replaying.current = false;
    }
  });

  useLayoutEffect(() => {
    if (!enabled) return;
    const doc = canvas.ownerDocument;
    const view = doc.defaultView!;
    const indicator = createDesktopCommentCursor(doc);
    let frame = 0;
    let displayed: PointerEvent | null = null;
    function sync() {
      const pointer = lastPointer.current;
      const next =
        pointer &&
        doc.elementFromPoint(pointer.clientX, pointer.clientY) === canvas
          ? pointer
          : null;
      if (displayed === next) return;
      displayed = next;
      indicator.move(next);
    }
    function tick() {
      // DOM overlays can move under a stationary cursor without a pointer event.
      sync();
      frame = view.requestAnimationFrame(tick);
    }
    syncCursor.current = sync;
    // Keydown can arm placement without a new move. Trust the current tool,
    // not the modifier flags stored on that earlier pointer event.
    tick();
    return () => {
      syncCursor.current = null;
      view.cancelAnimationFrame(frame);
      indicator.dispose();
    };
  }, [canvas, enabled]);

  useEffect(() => {
    const view = canvas.ownerDocument.defaultView!;
    function track(event: PointerEvent) {
      lastPointer.current =
        event.isPrimary &&
        (event.pointerType === "mouse" || event.pointerType === "pen") &&
        event.buttons === 0
          ? event
          : null;
      idlePointer.current =
        event.target === canvas ? lastPointer.current : null;
      syncCursor.current?.();
      if (idlePointer.current && event.type === "pointermove")
        recordPointerMove(event);
    }
    function leave() {
      idlePointer.current = null;
      reset();
    }
    function exitViewport() {
      lastPointer.current = null;
      syncCursor.current?.();
      leave();
    }
    view.addEventListener("pointermove", track, true);
    view.addEventListener("pointerdown", track, true);
    view.addEventListener("pointerup", track, true);
    // Canvas R3F listeners receive pointerup first; a missed release must still disarm.
    view.addEventListener("pointerup", clearTap);
    view.addEventListener("pointercancel", exitViewport);
    view.addEventListener("blur", exitViewport);
    canvas.ownerDocument.documentElement.addEventListener(
      "pointerleave",
      exitViewport,
    );
    canvas.addEventListener("pointerleave", leave);
    canvas.addEventListener("lostpointercapture", clearTap);
    return () => {
      view.removeEventListener("pointermove", track, true);
      view.removeEventListener("pointerdown", track, true);
      view.removeEventListener("pointerup", track, true);
      view.removeEventListener("pointerup", clearTap);
      view.removeEventListener("pointercancel", exitViewport);
      view.removeEventListener("blur", exitViewport);
      canvas.ownerDocument.documentElement.removeEventListener(
        "pointerleave",
        exitViewport,
      );
      canvas.removeEventListener("pointerleave", leave);
      canvas.removeEventListener("lostpointercapture", clearTap);
      idlePointer.current = null;
      lastPointer.current = null;
    };
  }, [canvas]);

  useEffect(() => {
    // The rendered frame already has the final controls and projection changes.
    // Comparing that view also prevents a preview render from sampling again.
    if (enabled && movePointer) return addAfterEffect(() => refreshHover());
    sampledView.current = null;
    clearTap();
  }, [enabled, movePointer]);

  function accepts(event: PointerEvent) {
    return (
      enabled &&
      allowed() &&
      event.target === canvas &&
      event.isPrimary &&
      (event.pointerType === "mouse" || event.pointerType === "pen") &&
      (replaying.current || getAnchorToolModifier(event).pressed)
    );
  }

  function normalAt(hit: SceneSurfaceHit) {
    const normal = hit.resolveSurfaceNormal
      ? hit.resolveSurfaceNormal()
      : hit.normal;
    return normal?.every(Number.isFinite) && normal.some((value) => value !== 0)
      ? normal
      : null;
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
      const normal = normalAt(hit);
      setPreview(normal ? { position: hit.position, normal } : null);
    }
  });
  useSceneEvent("surfacePointerDown", ({ hit, event: { nativeEvent } }) => {
    clear();
    if (!accepts(nativeEvent) || nativeEvent.button !== 0) return;
    const current = captureCommentSurface();
    const frame = capturePausedCameraCommentContact();
    if (!current() || !frame(hit.placementFrame)) return;
    ownsFrame.current = frame;
    ownsHit.current = current;
    downHit.current = hit;
    tap.handlePointerDown(hit, nativeEvent);
  });
  useSceneEvent("surfacePointerUp", ({ hit, event: { nativeEvent } }) => {
    if (accepts(nativeEvent) && nativeEvent.button === 0) {
      tap.handlePointerMove(hit, nativeEvent);
      tap.handlePointerUp(nativeEvent);
    }
    clear();
  });
  useSceneEvent("surfacePointerOut", clear);
  useSceneEvent("surfacePointerCancel", clear);
  return enabled ? preview : null;
}
