"use client";

import { FLOATING_PANEL_Z_INDEX } from "@camera-path/ui-kit";
import type { DesktopCommentPanelSide } from "@camera-path/types/editor-state";
import { cn } from "@camera-path/ui-kit/lib/cn";
import {
  AnnotationCanvas,
  type AnnotationCanvasProps,
} from "../comments/annotation-canvas";
import { AnnotationToolbar } from "../comments/annotation-toolbar";

export function DesktopAnnotationLayer({
  onClose,
  panelSide,
  ...canvas
}: AnnotationCanvasProps & {
  onClose: () => void;
  panelSide: DesktopCommentPanelSide;
}) {
  return (
    <div
      data-scene-annotation
      className="absolute inset-0 select-none overflow-hidden"
      style={{ zIndex: FLOATING_PANEL_Z_INDEX - 1 }}
    >
      <AnnotationCanvas {...canvas} />
      <div
        data-annotation-edge
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 shadow-[inset_0_0_12px_#ff3e8670]"
      />
      <AnnotationToolbar
        annotation={canvas.annotation}
        locked={canvas.locked}
        onClose={onClose}
        className={cn(
          "absolute top-3 flex items-center gap-2 rounded-lg border bg-background px-2 py-1 shadow",
          panelSide === "left" ? "right-3" : "left-3",
        )}
      />
    </div>
  );
}
