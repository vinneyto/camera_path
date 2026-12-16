"use client";
import { useShallow } from "zustand/react/shallow";
import { useEditorStore } from "./store-provider";
import { readSelectedObjectId } from "./read-selected-object-id";

export function useSceneInteraction() {
  return useEditorStore(
    useShallow((state) => ({
      hoveredObjectId: state.sceneInteraction.hoveredObjectId,
      selectedObjectId: readSelectedObjectId(state),
      widget: state.sceneInteraction.widget,
    })),
  );
}
