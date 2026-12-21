"use client";

import { useEditorActions } from "@camera-path/actions";
import { useSceneInteraction } from "@camera-path/store";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { usePendingScenePreview } from "@camera-path/store/use-pending-scene-preview";
import { Html } from "@react-three/drei";
import { MapPin } from "lucide-react";
import { useEffect, useId, type PointerEvent } from "react";
import type { CommentThreadStatus } from "@camera-path/types/api";
import type { Vec3 } from "@camera-path/types/project";
import { ANCHOR_ICON_Z_INDEX_RANGE } from "@camera-path/ui-kit";
import { cn } from "@camera-path/ui-kit/lib/cn";
import { MarkerGlyph } from "../scene/marker-glyph";
import { MOBILE_POINT_MARKER_SIZE } from "../constants";
import type { MarkerPointerProps } from "../scene/use-marker-drag";

const workflowDescriptions = {
  not_in_progress: "Not in progress",
  in_progress: "In progress",
  done: "Done",
} satisfies Record<CommentThreadStatus, string>;

export function MobilePointMarker({
  position,
  text,
  onOpen,
  commentId,
  buttonId,
  selected,
  workflowStatus,
  dragPointer,
  previewAnchor,
}: {
  position: Vec3;
  text?: string;
  onOpen?: () => void;
  commentId?: string;
  buttonId?: string;
  selected?: boolean;
  workflowStatus?: CommentThreadStatus;
  dragPointer?: MarkerPointerProps;
  previewAnchor?: boolean;
}) {
  const workflowDescriptionId = useId();
  const { canEdit } = useAuth();
  const preview = usePendingScenePreview();
  const status =
    canEdit && commentId ? preview?.status.get(commentId) : undefined;
  const conflict = status && status.state !== "included";
  const { hoverObject } = useEditorActions();
  const { hoveredObjectId } = useSceneInteraction();
  const hoverId = commentId && onOpen ? `comment:${commentId}` : null;
  const hovered = hoverId !== null && hoveredObjectId === hoverId;

  // Removal (including hiding/disabling the pin) need not emit a pointer leave.
  useEffect(() => {
    if (!hoverId) return;
    return () => hoverObject({ id: null, ifCurrentId: hoverId });
  }, [hoverId, hoverObject]);

  function clearHover() {
    if (hoverId) hoverObject({ id: null, ifCurrentId: hoverId });
  }

  function reportHover(event: PointerEvent<HTMLButtonElement>) {
    // Use pointerover, not React's pointerenter synthesized from the outgoing
    // pointerout: the canvas clears its own hover on native pointerleave.
    if (event.pointerType === "touch") clearHover();
    else if (hoverId && event.buttons === 0) hoverObject({ id: hoverId });
  }

  return (
    <Html
      position={position}
      center
      zIndexRange={ANCHOR_ICON_Z_INDEX_RANGE}
      style={{ pointerEvents: onOpen ? "auto" : "none" }}
    >
      {text !== undefined ? (
        <button
          data-scene-marker
          id={buttonId}
          type="button"
          aria-label={`Open comment: ${text.slice(0, 80)}`}
          aria-describedby={
            workflowStatus || conflict ? workflowDescriptionId : undefined
          }
          aria-expanded={selected}
          disabled={!onOpen}
          className={cn(
            "group/comment-pin grid size-11 place-items-center rounded-full focus-visible:outline-2 focus-visible:outline-primary",
            buttonId &&
              "data-[pointer-focus-return]:focus-visible:outline-none",
            dragPointer ? "touch-none" : "touch-manipulation",
          )}
          onPointerOver={reportHover}
          onPointerMove={reportHover}
          onPointerLeave={clearHover}
          onPointerCancel={clearHover}
          onPointerDown={
            dragPointer?.onPointerDown ?? ((event) => event.stopPropagation())
          }
          onPointerUp={(event) => event.stopPropagation()}
          onClickCapture={dragPointer?.onClickCapture}
          onBlur={(event) => {
            delete event.currentTarget.dataset.pointerFocusReturn;
          }}
          onKeyDown={(event) => {
            // A new keyboard interaction restores native focus visibility.
            if (event.key !== "Escape")
              delete event.currentTarget.dataset.pointerFocusReturn;
          }}
          onClick={(event) => {
            event.stopPropagation();
            if (buttonId && onOpen) {
              // Desktop panel focus is moved into its composer. Record how its
              // trigger was activated before that focus transfer.
              delete event.currentTarget.dataset.pointerFocusReturn;
              event.currentTarget.dataset.commentActivation =
                event.detail === 0 ? "keyboard" : "pointer";
            }
            onOpen?.();
          }}
        >
          <span
            data-hovered={hovered || undefined}
            className={cn(
              "relative grid place-items-center rounded-full",
              !previewAnchor &&
                "shadow-md group-aria-expanded/comment-pin:outline-2 group-aria-expanded/comment-pin:outline-offset-0 group-aria-expanded/comment-pin:outline-ring",
            )}
            style={{
              width: MOBILE_POINT_MARKER_SIZE.comment,
              height: MOBILE_POINT_MARKER_SIZE.comment,
            }}
          >
            <span className="pointer-events-none absolute left-1/2 top-1/2 size-0">
              <MarkerGlyph
                kind={previewAnchor ? "anchor" : "comment"}
                hovered={hovered}
              />
            </span>
            {!previewAnchor && conflict && (
              <span
                aria-hidden="true"
                data-comment-conflict
                className="pointer-events-none absolute top-0 right-0 size-2.5 rounded-full bg-red-600 ring-1 ring-white dark:bg-red-400 dark:ring-black"
              />
            )}
            {!previewAnchor &&
              !conflict &&
              workflowStatus &&
              workflowStatus !== "not_in_progress" && (
                <span
                  aria-hidden="true"
                  data-comment-status={workflowStatus}
                  className={`pointer-events-none absolute top-0 right-0 size-2.5 rounded-full ring-1 ring-primary ring-inset ${
                    workflowStatus === "in_progress"
                      ? "bg-yellow-400 [.dark_&]:bg-yellow-700"
                      : "bg-emerald-400 [.dark_&]:bg-emerald-700"
                  }`}
                />
              )}
          </span>
          {(workflowStatus || conflict) && (
            <span id={workflowDescriptionId} hidden>
              {conflict ? "Scene proposal conflict. " : ""}
              {workflowStatus && workflowDescriptions[workflowStatus]}
            </span>
          )}
        </button>
      ) : (
        <span
          data-scene-marker
          aria-hidden="true"
          className="pointer-events-none grid place-items-center rounded-full bg-background text-primary shadow-lg"
          style={{
            width: MOBILE_POINT_MARKER_SIZE.surface,
            height: MOBILE_POINT_MARKER_SIZE.surface,
          }}
        >
          <MapPin className="size-5" />
        </span>
      )}
    </Html>
  );
}
