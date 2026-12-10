"use client";
import { useDeleteAnchorMutation } from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useAnchors } from "@camera-path/api/resources";
import { useCameraState } from "@camera-path/store";
import { SceneObject } from "@camera-path/scene-runtime/interaction/scene-object";
import { anchorObjectId } from "@camera-path/types/anchor-object-id";

import {
  useAddAnchorMutation,
  useUpdateAnchorMutation,
} from "@camera-path/actions";
import { useMobilePoint } from "@camera-path/scene-runtime/viewport/mobile-point-provider";
import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { useSceneEvent } from "@camera-path/scene-runtime/viewport/use-scene-event";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import type { Anchor } from "@camera-path/types/project";
import { useEffect } from "react";
import { getAnchorLabel } from "../lib/get-anchor-label";
import { useActiveEditorTool } from "../ports/use-active-editor-tool";
import { useGeneratingAnchors } from "../ports/use-generating-anchors";
import { AnchorToolShortcut } from "../ui/anchor-tool-shortcut";
import { AnchorHeightEditingOverlay } from "./anchor-height-editing-overlay";
import { AnchorMarker } from "./anchor-marker";
import { AnchorPlacementPreview } from "./anchor-placement-preview";
import { useAnchorHeightEditing } from "./use-anchor-height-editing";
import { useAnchorPlacement } from "./use-anchor-placement";
import { createSurfaceAnchor } from "./create-surface-anchor";
const EMPTY: Anchor[] = [];
export function AnchorsScene() {
  const query = useAnchors();
  const items = query.data?.data ?? EMPTY;
  const generatingAnchors = useGeneratingAnchors();
  const mode = useCameraState().cameraMode;
  const canEdit = useAuth().canEdit;
  const activeTool = useActiveEditorTool();
  const placingPoint = useMobilePoint()?.placing === true;
  const services = useSceneServices();
  const viewport = useViewportServices();
  const add = useAddAnchorMutation();
  const update = useUpdateAnchorMutation();
  const deletion = useDeleteAnchorMutation();
  const busy = add.isPending || update.isPending || deletion.isPending;
  const placement = useAnchorPlacement({
    onPlace: (position, normal) => {
      if (!busy && canEdit)
        add.mutate(createSurfaceAnchor(items, position, normal));
    },
  });
  const height = useAnchorHeightEditing({
    anchors: items,
    onCommit: async (anchorId, lift) => {
      await update.mutateAsync({ anchorId, lift }).catch(() => undefined);
    },
  });
  const enabled =
    canEdit && !placingPoint && mode === "orbit" && activeTool !== "cloud";
  useSceneEvent("surfacePointerDown", ({ hit, event }) => {
    if (enabled) placement.surfaceEventProps.onSurfacePointerDown(hit, event);
  });
  useSceneEvent("surfacePointerMove", ({ hit, event }) => {
    if (enabled) placement.surfaceEventProps.onSurfacePointerMove(hit, event);
  });
  useSceneEvent("surfacePointerUp", ({ hit, event }) => {
    if (enabled) placement.surfaceEventProps.onSurfacePointerUp(hit, event);
  });
  useSceneEvent("surfacePointerOut", () =>
    placement.surfaceEventProps.onPointerOut(),
  );
  useSceneEvent("surfacePointerCancel", (event) =>
    placement.surfaceEventProps.onPointerCancel(event),
  );
  useSceneEvent("controlsChange", () => placement.handleControlsChange());
  useEffect(() => {
    services.backend.invalidate();
  }, [items, services.backend]);
  const error = add.error ?? update.error ?? deletion.error ?? query.error;
  useEffect(() => {
    viewport.setMessage(
      "anchors.error",
      error ? { text: error.message, error: true } : null,
    );
    return () => viewport.setMessage("anchors.error", null);
  }, [viewport, error]);
  const cursor =
    mode === "orbit" &&
    (height.hoveredAnchorId || activeTool === "anchor-height")
      ? "default"
      : null;
  useEffect(() => {
    viewport.setCursor("anchors.scene", cursor);
    return () => viewport.setCursor("anchors.scene", null);
  }, [viewport, cursor]);
  return (
    <>
      {canEdit && <AnchorToolShortcut />}
      {mode === "orbit" && (
        <>
          {canEdit && placement.previewHit && (
            <AnchorPlacementPreview
              backend={services.backend}
              hit={placement.previewHit}
              label={getAnchorLabel(items)}
            />
          )}
          {[...items]
            .sort((a, b) => a.id.localeCompare(b.id))
            .map((anchor) => (
              <SceneObject
                key={anchor.id}
                sceneObjectID={anchorObjectId(anchor.id)}
                hoverable={!placingPoint && activeTool === null}
                selectable={false}
                clickable={!placingPoint && activeTool === null}
              >
                {({ hovered, selected }) => (
                  <AnchorMarker
                    generationPending={generatingAnchors.has(anchor.id)}
                    anchor={
                      height.preview?.anchorId === anchor.id
                        ? {
                            ...anchor,
                            lift: height.preview.lift,
                            lift_axis: "world_up",
                          }
                        : anchor
                    }
                    hovered={hovered}
                    selectable={!placingPoint && activeTool === null}
                    dragging={
                      height.preview?.anchorId === anchor.id &&
                      height.preview.dragging
                    }
                    selected={selected}
                    {...(canEdit && !placingPoint
                      ? height.getAnchorInteractionProps(anchor)
                      : {})}
                    onContextMenu={
                      canEdit && !placingPoint
                        ? (event) => {
                            event.stopPropagation();
                            event.nativeEvent.preventDefault();
                            viewport.openMenu(
                              [
                                {
                                  destructive: true,
                                  disabled: deletion.isPending,
                                  label: `Delete anchor ${anchor.label}`,
                                  onSelect: () => deletion.mutate(anchor.id),
                                },
                              ],
                              {
                                x: event.nativeEvent.clientX,
                                y: event.nativeEvent.clientY,
                              },
                            );
                          }
                        : undefined
                    }
                  />
                )}
              </SceneObject>
            ))}
          {canEdit && height.activeAnchor && (
            <AnchorHeightEditingOverlay
              anchor={height.activeAnchor}
              backend={services.backend}
              dragging={height.preview?.dragging ?? false}
              lift={height.preview?.lift ?? height.activeAnchor.lift}
            />
          )}
        </>
      )}
    </>
  );
}
