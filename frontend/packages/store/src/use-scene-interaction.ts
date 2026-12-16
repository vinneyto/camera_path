"use client";
import { useEditorStore } from "./store-provider";

export function useSceneInteraction() {
  const { hoveredObjectId, selectedTarget, widget } = useEditorStore(
    (state) => state.sceneInteraction,
  );
  return {
    hoveredObjectId,
    selectedObjectId:
      selectedTarget?.kind === "object" ? selectedTarget.id : null,
    widget,
  };
}
