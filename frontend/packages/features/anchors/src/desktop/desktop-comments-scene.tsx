"use client";

import { useEditorActions } from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useCommentPins } from "@camera-path/api/resources/use-comment-pins";
import { mapGroupPresentationPoint } from "@camera-path/scene-runtime/interaction/map-group-presentation-point";
import {
  mapTimelineCommentPoint,
  useTimelineCommentOffsets,
} from "@camera-path/scene-runtime/viewport/timeline-comment-offsets";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { useGroupPresentationOffsets } from "@camera-path/scene-runtime/viewport/viewport-provider";
import {
  useCameraState,
  useDesktopCommentSelection,
  useEditorTool,
  usePlaybackState,
} from "@camera-path/store";
import { MobilePointMarker } from "../mobile/mobile-point-marker";
import type { useMarkerDrag } from "../scene/use-marker-drag";
import { useDesktopCommentPlacement } from "./use-desktop-comment-placement";

export function DesktopCommentsScene({
  drag,
  hiddenIds,
  visibleCommentProposals,
  previewPresentation,
}: {
  drag?: ReturnType<typeof useMarkerDrag>;
  hiddenIds?: ReadonlySet<string>;
  visibleCommentProposals?: ReadonlySet<string>;
  previewPresentation?: object;
}) {
  const mobile = useMobileScene();
  const { canEdit } = useAuth();
  const { cameraMode } = useCameraState();
  const { playing } = usePlaybackState();
  const { activeTool } = useEditorTool();
  const selection = useDesktopCommentSelection();
  const offsets = useGroupPresentationOffsets();
  const dropOffsets = useTimelineCommentOffsets();
  const display = (
    point: Parameters<typeof mapTimelineCommentPoint>[0],
    id: string,
  ) =>
    mapTimelineCommentPoint(
      mapGroupPresentationPoint(point, offsets?.get(id)),
      dropOffsets?.get(id),
    );
  const { selectDesktopComment, selectSceneTarget } = useEditorActions();
  const show = !mobile;
  const placing = show && cameraMode === "orbit" && !playing;
  const query = useCommentPins(show);
  useDesktopCommentPlacement(
    show &&
      !playing &&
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
      {selection?.kind === "surface" &&
        (!selection.hit.preview ||
          selection.hit.preview.presentation === previewPresentation) && (
          <MobilePointMarker
            position={
              selection.hit.preview
                ? selection.hit.position
                : display(
                    selection.hit.position,
                    selection.hit.sceneObjectId ?? "",
                  )
            }
          />
        )}
      {pins
        .filter(({ id }) => !hiddenIds?.has(id) || id === pendingPin?.id)
        .filter(
          ({ preview_proposal_id }) =>
            !preview_proposal_id ||
            visibleCommentProposals?.has(preview_proposal_id),
        )
        .map((pin) => (
          <MobilePointMarker
            key={pin.id}
            commentId={pin.id}
            buttonId={`desktop-comment-pin-${pin.id}`}
            position={
              drag?.preview?.id === pin.id
                ? drag.preview.position
                : pin.preview_proposal_id
                  ? pin.position
                  : display(pin.position, pin.scene_object_id ?? "")
            }
            previewAnchor={
              drag?.preview?.id === pin.id && drag.preview.icon === "anchor"
            }
            dragPointer={
              // Conversion still uses canonical coordinates. A displaced pin
              // remains openable but isn't a drag handle until reassembled.
              placing &&
              canEdit &&
              (pin.preview_proposal_id ||
                (!offsets?.get(pin.scene_object_id ?? "")?.lengthSq() &&
                  !dropOffsets?.has(pin.scene_object_id ?? "")))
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
