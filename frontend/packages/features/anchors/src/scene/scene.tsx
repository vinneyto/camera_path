"use client";

import {
  useDeleteAnchorMutation,
  useEditorActions,
} from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useAnchors } from "@camera-path/api/resources";
import { useCommentPins } from "@camera-path/api/resources/use-comment-pins";
import { SceneObject } from "@camera-path/scene-runtime/interaction/scene-object";
import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import {
  useCameraState,
  useEditorTool,
  usePlaybackState,
} from "@camera-path/store";
import { anchorObjectId } from "@camera-path/types/anchor-object-id";
import type { Anchor } from "@camera-path/types/project";
import { useEffect } from "react";
import { DesktopCommentsScene } from "../desktop/desktop-comments-scene";
import { MobilePointsScene } from "../mobile/mobile-points-scene";
import { useGeneratingAnchors } from "../ports/use-generating-anchors";
import { AnchorToolShortcut } from "../ui/anchor-tool-shortcut";
import { AnchorContextMenu } from "./anchor-context-menu";
import { AnchorMarker } from "./anchor-marker";
import { AnchorPlacementOwner } from "./anchor-placement-owner";
import { useMarkerDrag } from "./use-marker-drag";

const EMPTY: Anchor[] = [];

export function AnchorsScene() {
  const query = useAnchors();
  const { cameraMode } = useCameraState();
  const { playing } = usePlaybackState();
  const services = useSceneServices();
  const orbit = cameraMode === "orbit";
  const pins = useCommentPins(orbit && !playing).data;
  const heldOverlay = services.applyHandoff?.heldAnchorOverlay;
  const successorAnchors = services.applyHandoff?.successorAnchors;
  const items = heldOverlay?.items ?? query.data?.data ?? EMPTY;
  const anchorRevision =
    heldOverlay?.etag ?? query.data?.headers.get("ETag") ?? null;
  // Keep the DOM button's pointer handling, but give held anchors no edit lease.
  const editRevision = heldOverlay ? null : anchorRevision;
  const drafts = services.reviewAfter?.draftAnchors;
  const visibleCommentProposals = new Set(
    Array.from(
      services.reviewAfter?.commentSurfaces?.values() ?? [],
      ({ proposalId }) => proposalId,
    ),
  );
  const overlayDrafts = heldOverlay ? heldOverlay.draftAnchors : drafts;
  const pinRevision = pins?.headers.get("ETag");
  // Lists are refreshed independently. If one response includes the other
  // marker type first, render only the newer representation of that ID.
  function anchorsAreNewer(revision: string | null) {
    return (
      Number(revision?.slice(1, -1) ?? -1) >=
      Number(pinRevision?.slice(1, -1) ?? -1)
    );
  }
  // A later pin list cannot replace an anchor in the held overlay either.
  const preferOverlayAnchors = !!heldOverlay || anchorsAreNewer(anchorRevision);
  const hiddenPins = new Set(
    preferOverlayAnchors ? items.map(({ id }) => id) : [],
  );
  const { canEdit, userId, pending: authPending } = useAuth();
  const { activeTool } = useEditorTool();
  const { referenceChatObject, hoverObject } = useEditorActions();
  const viewport = useViewportServices();
  const generating = useGeneratingAnchors();
  const deletion = useDeleteAnchorMutation();
  const drag = useMarkerDrag(canEdit && orbit && !playing);
  const pending = drag.pending;
  // Do not hand over to the destination until the mutation (including cache
  // reconciliation) settles. Retain the source even if its own query finishes
  // before the destination list, and suppress the duplicate in the other list.
  if (pending?.kind === "comment") {
    hiddenPins.delete(pending.marker.id);
  } else if (pending?.kind === "anchor") {
    hiddenPins.add(pending.marker.id);
  }
  function visibleAnchors(anchors: readonly Anchor[], preferAnchors: boolean) {
    const hidden = new Set(
      !preferAnchors && pins?.status === 200
        ? pins.data.map(({ id }) => id)
        : [],
    );
    if (pending) hidden.add(pending.marker.id);
    const displayed = anchors.filter(({ id }) => !hidden.has(id));
    if (pending?.kind === "anchor") displayed.push(pending.marker);
    return displayed;
  }
  const displayedAnchors = visibleAnchors(items, preferOverlayAnchors);
  function markerPose(anchor: Anchor) {
    const preview = drag.preview?.id === anchor.id ? drag.preview : null;
    return {
      anchor: preview
        ? { ...anchor, lift_axis: "world_up" as const, lift: preview.lift }
        : anchor,
      dragging: preview !== null,
      previewComment: preview?.icon === "comment",
    };
  }
  const error = deletion.error ?? query.error;
  useEffect(() => {
    services.backend.invalidate();
  }, [items, successorAnchors?.items, services.backend, drafts, overlayDrafts]);
  useEffect(() => {
    viewport.setMessage(
      "anchors.error",
      error ? { text: error.message, error: true } : null,
    );
    return () => viewport.setMessage("anchors.error", null);
  }, [viewport, error]);

  return (
    <>
      {canEdit && <AnchorToolShortcut />}
      {canEdit &&
        userId &&
        !authPending &&
        orbit &&
        !playing &&
        !services.viewer && (
          <AnchorPlacementOwner
            key={userId}
            pins={pins}
            hiddenIds={hiddenPins}
            drag={drag}
            deletionPending={deletion.isPending}
          />
        )}
      <DesktopCommentsScene
        drag={drag}
        hiddenIds={hiddenPins}
        visibleCommentProposals={visibleCommentProposals}
        previewPresentation={services.reviewAfter}
      />
      <MobilePointsScene
        drag={drag}
        hiddenIds={hiddenPins}
        visibleCommentProposals={visibleCommentProposals}
        previewPresentation={services.reviewAfter}
      />
      {/* Only the guarded renderer sees the provisional successor. The held
          labels and reference colliders stay with the last acknowledged draw. */}
      {orbit && successorAnchors && (
        <>
          {drafts?.map(({ key, data }) => (
            <AnchorMarker key={key} anchor={data} presentation="geometry" />
          ))}
          {visibleAnchors(
            successorAnchors.items,
            anchorsAreNewer(successorAnchors.etag),
          ).map((anchor) => (
            <AnchorMarker
              key={anchor.id}
              {...markerPose(anchor)}
              presentation="geometry"
            />
          ))}
        </>
      )}
      {orbit &&
        overlayDrafts?.map(({ key, data }) => (
          // The ordinary appearance, without a pick owner, collider or action button.
          <AnchorMarker
            key={key}
            anchor={data}
            presentation={successorAnchors ? "overlay" : undefined}
          />
        ))}
      {orbit &&
        displayedAnchors
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((anchor) => {
            const id = anchorObjectId(anchor.id);
            const generationPending = generating.has(anchor.id);
            const converting = pending?.marker.id === anchor.id;
            const referenceable = activeTool === null && !converting;
            const editable = canEdit && !converting && !heldOverlay;
            return (
              <AnchorContextMenu
                key={anchor.id}
                label={anchor.label}
                enabled={editable && referenceable}
                deleting={deletion.isPending}
                onDelete={() => deletion.mutate(anchor.id)}
              >
                {(openMenu) => (
                  <SceneObject
                    sceneObjectID={id}
                    hoverable={referenceable}
                    selectable={false}
                    clickable={referenceable}
                  >
                    {({ hovered, selected }) => (
                      <AnchorMarker
                        {...markerPose(anchor)}
                        presentation={successorAnchors ? "overlay" : undefined}
                        generationPending={generationPending}
                        hovered={hovered}
                        selectable={referenceable}
                        selected={selected}
                        markerButton={
                          canEdit && !converting
                            ? {
                                ...(!generationPending && !playing
                                  ? drag.interaction(anchor.id, editRevision, {
                                      base: anchor.surface_position,
                                      kind: "anchor",
                                      marker: anchor,
                                      // Convert the legacy offset's length into a world-Y preview;
                                      // the axis changes at drag start, never the stored base.
                                      height:
                                        anchor.lift_axis === "world_up"
                                          ? Math.max(0, anchor.lift)
                                          : Math.abs(anchor.lift) *
                                            Math.hypot(
                                              ...anchor.surface_normal,
                                            ),
                                      legacyPosition:
                                        anchor.lift_axis === "surface_normal"
                                          ? [
                                              anchor.surface_position[0] +
                                                anchor.surface_normal[0] *
                                                  anchor.lift,
                                              anchor.surface_position[1] +
                                                anchor.surface_normal[1] *
                                                  anchor.lift,
                                              anchor.surface_position[2] +
                                                anchor.surface_normal[2] *
                                                  anchor.lift,
                                            ]
                                          : undefined,
                                    })
                                  : {}),
                                onClick: (event) => {
                                  event.stopPropagation();
                                  if (referenceable)
                                    referenceChatObject(anchor.label);
                                },
                                onPointerOver: (event) => {
                                  if (
                                    event.pointerType !== "touch" &&
                                    event.buttons === 0 &&
                                    activeTool === null
                                  )
                                    hoverObject({ id });
                                },
                                onPointerLeave: () =>
                                  hoverObject({ id: null, ifCurrentId: id }),
                                onContextMenu: (event) => {
                                  event.stopPropagation();
                                  event.preventDefault();
                                  if (editable && referenceable)
                                    openMenu({
                                      x: event.clientX,
                                      y: event.clientY,
                                    });
                                },
                              }
                            : undefined
                        }
                        onContextMenu={
                          editable
                            ? (event) => {
                                event.stopPropagation();
                                event.nativeEvent.preventDefault();
                                if (referenceable)
                                  openMenu({
                                    x: event.nativeEvent.clientX,
                                    y: event.nativeEvent.clientY,
                                  });
                              }
                            : undefined
                        }
                      />
                    )}
                  </SceneObject>
                )}
              </AnchorContextMenu>
            );
          })}
    </>
  );
}
