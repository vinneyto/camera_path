"use client";
import { Html } from "@react-three/drei";
import type { ThreeElements } from "@react-three/fiber";
import { MessageSquare } from "lucide-react";
import type { ComponentProps } from "react";

import { SurfaceTargetRing } from "@camera-path/scene-runtime/three/surface-target-ring";
import type { Anchor } from "@camera-path/types/project";
import { ANCHOR_ICON_Z_INDEX_RANGE } from "@camera-path/ui-kit";
import { cn } from "@camera-path/ui-kit/lib/cn";
import {
  ANCHOR_ICON_STROKE_WIDTH,
  ANCHOR_LABEL_BOTTOM,
  ANCHOR_MARKER_HIT_POSITION,
  ANCHOR_MARKER_HIT_RADIUS,
  ANCHOR_MARKER_HIT_SEGMENTS,
} from "../constants";
import { selectAnchorMarkerAppearance } from "../selectors/select-anchor-marker-appearance";
import { AnchorGlyph } from "./anchor-glyph";
import { AnchorSelectionCollider } from "./anchor-selection-collider";
import { AnchorGenerationIndicator } from "./anchor-generation-indicator";
import { observeAnchorMarkerTransform } from "./observe-anchor-marker-transform";

export interface AnchorMarkerProps extends Omit<
  ThreeElements["group"],
  "children" | "position"
> {
  anchor: Anchor;
  hovered?: boolean;
  selected?: boolean;
  dragging?: boolean;
  selectable?: boolean;
  generationPending?: boolean;
  previewComment?: boolean;
  markerButton?: Pick<
    ComponentProps<"button">,
    | "onPointerDown"
    | "onPointerOver"
    | "onPointerLeave"
    | "onClick"
    | "onClickCapture"
    | "onContextMenu"
  >;
}

export function AnchorMarkerContent({
  anchor,
  hovered = false,
  selected = false,
  dragging = false,
  selectable = false,
  generationPending = false,
  previewComment = false,
  markerButton,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  ...groupProps
}: AnchorMarkerProps) {
  const axis =
    anchor.lift_axis === "surface_normal" ? anchor.surface_normal : [0, 1, 0];
  const position = anchor.surface_position.map(
    (component, index) => component + axis[index] * anchor.lift,
  ) as [number, number, number];
  const surfaceOffset = axis.map((component) => -component * anchor.lift) as [
    number,
    number,
    number,
  ];

  const interactive =
    groupProps.onContextMenu !== undefined || onPointerDown !== undefined;
  const appearance = selectAnchorMarkerAppearance({
    hovered,
    selected,
    dragging,
  });

  return (
    <group {...groupProps} position={position}>
      <SurfaceTargetRing
        highlighted={appearance.highlighted}
        position={surfaceOffset}
      />
      {selectable && <AnchorSelectionCollider surfaceOffset={surfaceOffset} />}
      {(interactive || selectable) && (
        <mesh
          name="anchor-height-handle"
          position={ANCHOR_MARKER_HIT_POSITION}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
        >
          <sphereGeometry
            args={[
              ANCHOR_MARKER_HIT_RADIUS,
              ANCHOR_MARKER_HIT_SEGMENTS,
              ANCHOR_MARKER_HIT_SEGMENTS,
            ]}
          />
          <meshBasicMaterial depthWrite={false} opacity={0} transparent />
        </mesh>
      )}
      <Html
        ref={observeAnchorMarkerTransform}
        style={{ pointerEvents: "none" }}
        zIndexRange={ANCHOR_ICON_Z_INDEX_RANGE}
      >
        <div data-scene-marker className="relative size-0 select-none">
          {generationPending && <AnchorGenerationIndicator />}
          {previewComment ? (
            <MessageSquare
              aria-hidden
              className={cn(
                "absolute bottom-0 left-0 size-3.5 -translate-x-1/2 drop-shadow-sm transition-colors",
                appearance.iconColorClass,
              )}
              strokeWidth={ANCHOR_ICON_STROKE_WIDTH}
            />
          ) : (
            <AnchorGlyph colorClass={appearance.iconColorClass} />
          )}
          {!previewComment && (
            <span
              className={cn(
                "absolute left-0 -translate-x-1/2 whitespace-nowrap rounded border bg-background/90 px-1 py-0.5 text-xs font-semibold leading-none text-foreground shadow-sm",
                appearance.labelBorderClass,
              )}
              style={{ bottom: ANCHOR_LABEL_BOTTOM }}
            >
              {anchor.label}
            </span>
          )}
          {markerButton && (
            <button
              {...markerButton}
              type="button"
              aria-label={`Anchor: ${anchor.label}`}
              className="pointer-events-auto absolute -bottom-2 left-0 size-11 -translate-x-1/2 touch-none rounded-full focus-visible:outline-2 focus-visible:outline-primary"
            />
          )}
        </div>
      </Html>
    </group>
  );
}
