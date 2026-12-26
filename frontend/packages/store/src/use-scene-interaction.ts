"use client";
import { useEditorStore } from "./store-provider";

export function useSceneInteraction() {
  const {
    hoveredObjectId,
    selectedTarget,
    additionalObjectIds,
    groupPath,
    widget,
  } = useEditorStore((state) => state.sceneInteraction);
  return {
    hoveredObjectId,
    additionalObjectIds:
      selectedTarget?.kind === "object" ? additionalObjectIds : [],
    groupPath,
    selectedObjectId:
      selectedTarget?.kind === "object" ? selectedTarget.id : null,
    widget,
  };
}
