"use client";

import { useEffect } from "react";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useEditorActions } from "@camera-path/actions";
import {
  useCameraState,
  useEditorTool,
  useMobilePointSelection,
  usePlaybackState,
} from "@camera-path/store";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { useViewportPointSheet } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { MobilePointSheet } from "./mobile-point-sheet";

export function MobilePointOverlay() {
  const mobile = useMobileScene();
  const orbit = useCameraState().cameraMode === "orbit";
  const { canEdit } = useAuth();
  const { playing } = usePlaybackState();
  const idle = useEditorTool().activeTool === null;
  const selection = useMobilePointSelection();
  const { closeMobilePoint } = useEditorActions();
  const measure = useViewportPointSheet();
  const available =
    mobile &&
    orbit &&
    idle &&
    !playing &&
    (selection?.kind !== "surface" || canEdit);
  useEffect(() => {
    if (!available && selection) closeMobilePoint(selection);
  }, [available, closeMobilePoint, selection]);

  if (!available || !selection || !measure) return null;
  return (
    <MobilePointSheet
      key={selection.kind === "comment" ? selection.id : selection.modelId}
      selection={selection}
      onClose={() => closeMobilePoint(selection)}
      onPosition={measure.setTop}
    />
  );
}
