"use client";

import { Button, FLOATING_PANEL_Z_INDEX } from "@camera-path/ui-kit";
import { X } from "lucide-react";
import {
  AnnotationCanvas,
  type AnnotationCanvasProps,
} from "../comments/annotation-canvas";

export function DesktopAnnotationLayer({
  onClose,
  ...canvas
}: AnnotationCanvasProps & { onClose: () => void }) {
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
      <div className="absolute right-3 top-3 flex items-center gap-2 rounded-lg border bg-background px-2 py-1 shadow">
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
