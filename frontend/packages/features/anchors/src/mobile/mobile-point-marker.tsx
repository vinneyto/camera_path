"use client";

import { Html } from "@react-three/drei";
import { MessageSquare, MapPin } from "lucide-react";
import type { Vec3 } from "@camera-path/types/project";
import { ANCHOR_ICON_Z_INDEX_RANGE } from "@camera-path/ui-kit";
import { MOBILE_POINT_MARKER_SIZE } from "../constants";

export function MobilePointMarker({
  position,
  text,
  onOpen,
  buttonId,
  selected,
}: {
  position: Vec3;
  text?: string;
  onOpen?: () => void;
  buttonId?: string;
  selected?: boolean;
}) {
  return (
    <Html
      position={position}
      center
      zIndexRange={ANCHOR_ICON_Z_INDEX_RANGE}
      style={{ pointerEvents: onOpen ? "auto" : "none" }}
    >
      {text !== undefined ? (
        <button
          id={buttonId}
          type="button"
          aria-label={`Open comment: ${text.slice(0, 80)}`}
          aria-expanded={selected}
          disabled={!onOpen}
          className="group/comment-pin grid size-11 touch-manipulation place-items-center rounded-full focus-visible:outline-2 focus-visible:outline-primary"
          onPointerDown={(event) => event.stopPropagation()}
          onPointerUp={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            onOpen?.();
          }}
        >
          <span
            className="grid place-items-center rounded-full bg-primary text-primary-foreground shadow-md group-aria-expanded/comment-pin:outline-2 group-aria-expanded/comment-pin:-outline-offset-2 group-aria-expanded/comment-pin:outline-[color:color-mix(in_oklab,var(--ring),var(--primary-foreground)_45%)]"
            style={{
              width: MOBILE_POINT_MARKER_SIZE.comment,
              height: MOBILE_POINT_MARKER_SIZE.comment,
            }}
          >
            <MessageSquare aria-hidden="true" className="size-4" />
          </span>
        </button>
      ) : (
        <span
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
