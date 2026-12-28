"use client";

import { useEditorActions } from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useCommentPins } from "@camera-path/api/resources/use-comment-pins";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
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
  const { selectDesktopComment, selectSceneTarget } = useEditorActions();
  const show = !mobile && cameraMode === "orbit" && !playing;
  const query = useCommentPins(show);
  useDesktopCommentPlacement(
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
            buttonId={`desktop-comment-pin-${pin.id}`}
            position={
              drag?.preview?.id === pin.id
                ? drag.preview.position
                : pin.position
            }
            previewAnchor={
              drag?.preview?.id === pin.id && drag.preview.icon === "anchor"
            }
            dragPointer={
              canEdit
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
