"use client";
import { useClearTrajectoryMutation } from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useDisplayedTrajectory } from "@camera-path/api/resources";
import {
  useCameraState,
  useEditorTool,
  useSceneInteraction,
  useTrajectorySelection,
} from "@camera-path/store";

import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { useSceneContextMenu } from "@camera-path/scene-runtime/viewport/use-scene-context-menu";
import { trajectoryObjectId } from "@camera-path/types/trajectory-object-id";
import { useEffect } from "react";
import { TrajectoryLine } from "./trajectory-line";
export function TrajectoryScene() {
  const { trajectory, readOnly } = useDisplayedTrajectory();
  const selected = useTrajectorySelection();
  const mode = useCameraState().cameraMode;
  const tool = useEditorTool().activeTool;
  const canEdit = useAuth().canEdit;
  const deletion = useClearTrajectoryMutation();
  const menu = useSceneContextMenu({
    enabled:
      canEdit && !readOnly && mode === "orbit" && tool === null && !!trajectory,
    items: [
      {
        id: "delete",
        label: "Delete trajectory",
        destructive: true,
        disabled: deletion.isPending,
      },
    ],
    onSelect: () => deletion.mutate(undefined),
  });
  const services = useSceneServices();
  const viewport = useViewportServices();
  useEffect(() => {
    viewport.setMessage(
      "trajectory.error",
      deletion.error ? { text: deletion.error.message, error: true } : null,
    );
    return () => viewport.setMessage("trajectory.error", null);
  }, [viewport, deletion.error]);
  const hovered = useSceneInteraction().hoveredObjectId === trajectoryObjectId;
  const cursor =
    mode === "orbit" && tool === null && hovered ? "pointer" : null;
  useEffect(() => {
    viewport.setCursor("trajectory.scene", cursor);
    return () => viewport.setCursor("trajectory.scene", null);
  }, [viewport, cursor]);
  if (mode !== "orbit" || !trajectory) return null;
  return (
    <TrajectoryLine
      trajectory={trajectory}
      dark={services.dark}
      interactive={tool === null}
      previewSelected={readOnly ? selected : undefined}
      onOpenMenu={canEdit && !readOnly ? menu.openAt : undefined}
    />
  );
}
