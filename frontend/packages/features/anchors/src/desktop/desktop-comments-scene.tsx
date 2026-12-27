"use client";

import { useEditorActions } from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useCommentPins } from "@camera-path/api/resources/use-comment-pins";
import { mapGroupPresentationPoint } from "@camera-path/scene-runtime/interaction/map-group-presentation-point";
import { SurfaceTargetRing } from "@camera-path/scene-runtime/three/surface-target-ring";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { useGroupPresentationOffsets } from "@camera-path/scene-runtime/viewport/viewport-provider";
import {
  useCameraState,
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
  const { cameraMode } = useCameraState();
  const { playing } = usePlaybackState();
  const { activeTool } = useEditorTool();
  const selection = useDesktopCommentSelection();
  const offsets = useGroupPresentationOffsets();
  const { selectDesktopComment, selectSceneTarget } = useEditorActions();
  const show = !mobile && cameraMode === "orbit" && !playing;
  const query = useCommentPins(show);
  const preview = useDesktopCommentPlacement(
    show &&
      canEdit &&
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
    activeTool === null ||
    activeTool === "comment" ||
    activeTool === "anchor-height";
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
        <MobilePointMarker
          position={mapGroupPresentationPoint(
            selection.hit.position,
            offsets?.get(selection.hit.sceneObjectId ?? ""),
          )}
        />
      )}
      {pins
        .filter(({ id }) => !hiddenIds?.has(id) || id === pendingPin?.id)
        .map((pin) => (
          <MobilePointMarker
            key={pin.id}
            commentId={pin.id}
            buttonId={`desktop-comment-pin-${pin.id}`}
            position={
              drag?.preview?.id === pin.id
                ? drag.preview.position
                : mapGroupPresentationPoint(
                    pin.position,
                    offsets?.get(pin.scene_object_id ?? ""),
                  )
            }
            previewAnchor={
              drag?.preview?.id === pin.id && drag.preview.icon === "anchor"
            }
            dragPointer={
              // Conversion still uses canonical coordinates. A displaced pin
              // remains openable but isn't a drag handle until reassembled.
              canEdit && !offsets?.get(pin.scene_object_id ?? "")?.lengthSq()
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
