"use client";

import { useEditorActions } from "@camera-path/actions";
import {
  useCameraState,
  useEditorTool,
  useMobilePointSelection,
} from "@camera-path/store";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { useViewportPointSheet } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { MobilePointSheet } from "./mobile-point-sheet";

export function MobilePointOverlay() {
  const mobile = useMobileScene();
  const orbit = useCameraState().cameraMode === "orbit";
  const placing = useEditorTool().activeTool === "mobile-point";
  const selection = useMobilePointSelection();
  const { closeMobilePoint } = useEditorActions();
  const measure = useViewportPointSheet();
  if (!mobile || !orbit || !measure) return null;
  if (!selection) {
    return placing ? (
      <p
        role="status"
        className="pointer-events-none absolute left-3 top-3 max-w-32 rounded-md bg-background/90 px-2 py-1 text-xs shadow-sm"
      >
        Long-press a surface
      </p>
    ) : null;
  }
  return (
    <MobilePointSheet
      key={selection.kind === "comment" ? selection.id : selection.modelId}
      selection={selection}
      onClose={() => closeMobilePoint(selection)}
      onPosition={measure.setTop}
    />
  );
}
