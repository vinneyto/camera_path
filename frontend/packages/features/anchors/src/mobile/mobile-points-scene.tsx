"use client";

import { useEditorActions } from "@camera-path/actions";
import { useCommentPins } from "@camera-path/api/resources/use-comment-pins";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import {
  useCameraState,
  useEditorTool,
  useMobilePointSelection,
  usePlaybackState,
} from "@camera-path/store";
import { MobilePointMarker } from "./mobile-point-marker";
import type { useMarkerDrag } from "../scene/use-marker-drag";
import { useMobilePointGesture } from "./use-mobile-point-gesture";

export function MobilePointsScene({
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
  const orbit = useCameraState().cameraMode === "orbit";
  const { activeTool } = useEditorTool();
  const selection = useMobilePointSelection();
  const { selectMobilePoint } = useEditorActions();
  const { playing } = usePlaybackState();
  const show = mobile;
  const placing = show && orbit && !playing;
  const query = useCommentPins(show);
  useMobilePointGesture(
    placing && canEdit && activeTool === null,
    !selection,
    selectMobilePoint,
  );
  if (!show) return null;
  const savedPins = query.data?.status === 200 ? query.data.data : [];
  const pendingPin =
    drag?.pending?.kind === "comment" ? drag.pending.marker : null;
  const pins = pendingPin
    ? [...savedPins.filter(({ id }) => id !== pendingPin.id), pendingPin]
    : savedPins;
  // The open sheet owns selection until it closes; a background click, including
  // a click synthesized at the end of a drag, must not replace its draft.
  const canOpenPin =
    !selection && (activeTool === null || activeTool === "anchor-height");
  return (
    <>
      {selection?.kind === "surface" &&
        (!selection.hit.preview ||
          selection.hit.preview.presentation === previewPresentation) && (
          <MobilePointMarker position={selection.hit.position} />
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
            position={
              drag?.preview?.id === pin.id
                ? drag.preview.position
                : pin.position
            }
            previewAnchor={
              drag?.preview?.id === pin.id && drag.preview.icon === "anchor"
            }
            dragPointer={
              placing && canEdit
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
            onOpen={
              canOpenPin && pendingPin?.id !== pin.id
                ? () => selectMobilePoint({ kind: "comment", id: pin.id })
                : undefined
            }
          />
        ))}
    </>
  );
}
