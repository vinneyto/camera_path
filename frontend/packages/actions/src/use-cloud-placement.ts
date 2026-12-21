"use client";
import { useEditorTool } from "@camera-path/store";
import { useEditorActions } from "./actions-provider";
import { useSceneWriteGuard } from "./use-scene-write-guard";
import type { LibraryAsset } from "@camera-path/types/api";
export function useCloudPlacement() {
  const state = useEditorTool();
  const actions = useEditorActions();
  const allowed = useSceneWriteGuard();
  return {
    ...state,
    start: (asset: LibraryAsset) => {
      if (allowed()) actions.startCloudPlacement(asset);
    },
    cancel: () => {
      if (allowed()) actions.setActiveTool(null);
    },
  };
}
