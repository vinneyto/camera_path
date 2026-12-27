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
  const heldAnchors = services.applyHandoff?.heldAnchors;
  const successorAnchors = services.applyHandoff?.successorAnchors;
  const items =
    heldAnchors ?? successorAnchors?.items ?? query.data?.data ?? EMPTY;
  const anchorRevision = heldAnchors
    ? (services.applyHandoff?.heldBase?.etag ?? null)
    : (successorAnchors?.etag ?? query.data?.headers.get("ETag") ?? null);
  const pinRevision = pins?.headers.get("ETag");
  // Lists are refreshed independently. If one response includes the other
  // marker type first, render only the newer representation of that ID.
  const anchorsNewer =
    Number(anchorRevision?.slice(1, -1) ?? -1) >=
    Number(pinRevision?.slice(1, -1) ?? -1);
  const hiddenPins = new Set(anchorsNewer ? items.map(({ id }) => id) : []);
  const hiddenAnchors = new Set(
    !anchorsNewer && pins?.status === 200 ? pins.data.map(({ id }) => id) : [],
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
    hiddenAnchors.add(pending.marker.id);
    hiddenPins.delete(pending.marker.id);
  } else if (pending?.kind === "anchor") {
    hiddenPins.add(pending.marker.id);
    hiddenAnchors.delete(pending.marker.id);
  }
  const displayedAnchors =
    pending?.kind === "anchor"
      ? [...items.filter(({ id }) => id !== pending.marker.id), pending.marker]
      : items;
  const error = deletion.error ?? query.error;
  useEffect(() => {
    services.backend.invalidate();
  }, [items, services.backend, services.reviewAfter?.draftAnchors]);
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
      <DesktopCommentsScene drag={drag} hiddenIds={hiddenPins} />
      <MobilePointsScene drag={drag} hiddenIds={hiddenPins} />
      {orbit &&
        services.reviewAfter?.draftAnchors?.map(({ key, data }) => (
          // The ordinary appearance, without a pick owner, collider or action button.
          <AnchorMarker key={key} anchor={data} />
        ))}
      {orbit &&
        [...displayedAnchors]
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((anchor) => {
            if (hiddenAnchors.has(anchor.id)) return null;
            const id = anchorObjectId(anchor.id);
            const generationPending = generating.has(anchor.id);
            const converting = pending?.marker.id === anchor.id;
            const preview =
              drag.preview?.id === anchor.id ? drag.preview : null;
            function menu(x: number, y: number) {
              viewport.openMenu(
                [
                  {
                    destructive: true,
                    disabled: deletion.isPending,
                    label: `Delete anchor ${anchor.label}`,
                    onSelect: () => deletion.mutate(anchor.id),
                  },
                ],
                { x, y },
              );
            }
            return (
              <SceneObject
                key={anchor.id}
                sceneObjectID={id}
                hoverable={activeTool === null && !converting}
                selectable={false}
                clickable={activeTool === null && !converting}
              >
                {({ hovered, selected }) => (
                  <AnchorMarker
                    generationPending={generationPending}
                    anchor={
                      preview
                        ? {
                            ...anchor,
                            lift_axis: "world_up",
                            lift: preview.lift,
                          }
                        : anchor
                    }
                    previewComment={preview?.icon === "comment"}
                    hovered={hovered}
                    selectable={activeTool === null && !converting}
                    dragging={preview !== null}
                    selected={selected}
                    markerButton={
                      canEdit && !converting
                        ? {
                            ...(!generationPending && !playing
                              ? drag.interaction(anchor.id, anchorRevision, {
                                  base: anchor.surface_position,
                                  kind: "anchor",
                                  marker: anchor,
                                  // Convert the legacy offset's length into a world-Y preview;
                                  // the axis changes at drag start, never the stored base.
                                  height:
                                    anchor.lift_axis === "world_up"
                                      ? Math.max(0, anchor.lift)
                                      : Math.abs(anchor.lift) *
                                        Math.hypot(...anchor.surface_normal),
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
                              if (activeTool === null)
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
                              if (activeTool === null)
                                menu(event.clientX, event.clientY);
                            },
                          }
                        : undefined
                    }
                    onContextMenu={
                      canEdit && !converting
                        ? (event) => {
                            event.stopPropagation();
                            event.nativeEvent.preventDefault();
                            if (activeTool === null)
                              menu(
                                event.nativeEvent.clientX,
                                event.nativeEvent.clientY,
                              );
                          }
                        : undefined
                    }
                  />
                )}
              </SceneObject>
            );
          })}
    </>
  );
}
