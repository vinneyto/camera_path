"use client";

import { useEditorActions } from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useCommentPins } from "@camera-path/api/resources/use-comment-pins";
import { SurfaceTargetRing } from "@camera-path/scene-runtime/three/surface-target-ring";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { useDesktopMarkerLayer } from "@camera-path/scene-runtime/viewport/viewport-provider";
import {
  useCameraState,
  useCommentScenePreview,
  useDesktopCommentSelection,
  useEditorTool,
  usePlaybackState,
} from "@camera-path/store";
import { Suspense } from "react";
import { MobilePointMarker } from "../mobile/mobile-point-marker";
import type { useMarkerDrag } from "../scene/use-marker-drag";
import { useDesktopCommentPlacement } from "./use-desktop-comment-placement";

export function DesktopCommentsScene({
  drag,
  hiddenIds,
}: {
  drag?: ReturnType<typeof useMarkerDrag>;
  hiddenIds?: ReadonlySet<string>;
}) {
  const mobile = useMobileScene();
  const { canEdit } = useAuth();
  const scenePreview = useCommentScenePreview();
  const markerLayer = useDesktopMarkerLayer();
  const { cameraMode } = useCameraState();
  const { playing } = usePlaybackState();
  const { activeTool } = useEditorTool();
  const selection = useDesktopCommentSelection();
  const { selectDesktopComment, selectSceneTarget } = useEditorActions();
  const show = !mobile && cameraMode === "orbit" && !playing;
  const query = useCommentPins(show);
  const preview = useDesktopCommentPlacement(
    show &&
      canEdit &&
      !scenePreview &&
      activeTool === "comment" &&
      selection?.kind !== "surface",
    selectDesktopComment,
  );
  if (!show) return null;
  const savedPins = query.data?.status === 200 ? query.data.data : [];
  const pendingPin =
    drag?.pending?.kind === "comment" ? drag.pending.marker : null;
  const pins = pendingPin
    ? [...savedPins.filter(({ id }) => id !== pendingPin.id), pendingPin]
    : savedPins;
  const canOpenPin =
    !scenePreview?.restoring &&
    (Boolean(scenePreview) ||
      activeTool === null ||
      activeTool === "comment" ||
      activeTool === "anchor-height");
  return (
    <>
      {preview && (
        <Suspense fallback={null}>
          <SurfaceTargetRing
            position={preview.position}
            normal={preview.normal}
            highlighted
          />
        </Suspense>
      )}
      {selection?.kind === "surface" && (
        <MobilePointMarker position={selection.hit.position} />
      )}
      {pins
        .filter(({ id }) => !hiddenIds?.has(id) || id === pendingPin?.id)
        .map((pin) => (
          <MobilePointMarker
            key={pin.id}
            commentId={pin.id}
            buttonId={`desktop-comment-pin-${pin.id}`}
            portal={markerLayer}
            position={
              drag?.preview?.id === pin.id
                ? drag.preview.position
                : pin.position
            }
            previewAnchor={
              drag?.preview?.id === pin.id && drag.preview.icon === "anchor"
            }
            dragPointer={
              canEdit && !scenePreview
                ? drag?.interaction(
                    pin.id,
                    query.data?.headers.get("ETag") ?? null,
                    {
                      kind: "comment",
                      base: pin.position,
                      marker: pin,
                    },
                  )
                : undefined
            }
            text={pin.text}
            selected={selection?.kind === "comment" && selection.id === pin.id}
            workflowStatus={pin.status}
            onOpen={
              canOpenPin && pendingPin?.id !== pin.id
                ? () =>
                    selectSceneTarget({
                      target: { kind: "comment", id: pin.id },
                    })
                : undefined
            }
          />
        ))}
    </>
  );
}
