"use client";
import { usePreviewTrajectory } from "./use-preview-trajectory";
import { useSceneInteraction } from "./use-scene-interaction";
import { useEditorStore } from "./store-provider";
import { trajectoryObjectId } from "@camera-path/types/trajectory-object-id";

export function useTrajectorySelection() {
  const preview = usePreviewTrajectory();
  const previewSelected = useEditorStore(
    (state) => state.previewTrajectorySelected,
  );
  const { selectedObjectId } = useSceneInteraction();
  return preview ? previewSelected : selectedObjectId === trajectoryObjectId;
}
