"use client";

import { Button, FLOATING_PANEL_Z_INDEX } from "@camera-path/ui-kit";
import type { DesktopCommentPanelSide } from "@camera-path/types/editor-state";
import { cn } from "@camera-path/ui-kit/lib/cn";
import { X } from "lucide-react";
import {
  AnnotationCanvas,
  type AnnotationCanvasProps,
} from "../comments/annotation-canvas";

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
      <div
        className={cn(
          "absolute top-3 flex items-center gap-2 rounded-lg border bg-background px-2 py-1 shadow",
          panelSide === "left" ? "right-3" : "left-3",
        )}
      >
        <p className="text-xs">
          {canvas.locked ? "Annotation ready" : "Draw on the scene"}
        </p>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label="Close annotation"
          onClick={onClose}
        >
          <X aria-hidden="true" className="size-4" />
        </Button>
      </div>
    </div>
  );
}
