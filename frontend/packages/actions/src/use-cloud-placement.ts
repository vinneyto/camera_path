"use client";
import { useEditorTool } from "@camera-path/store";
import { useEditorActions } from "./actions-provider";
import { useSceneWriteGuard } from "./use-scene-write-guard";
import { useCallback } from "react";
export function useCloudPlacement() {
  const state = useEditorTool();
  const { startCloudPlacement, cancelCloudPlacement } = useEditorActions();
  const allowed = useSceneWriteGuard();
  // The scene edits owner leases these callbacks until the write epoch changes.
  const start = useCallback(
    (...args: Parameters<typeof startCloudPlacement>) => {
      if (allowed()) return startCloudPlacement(...args);
    },
    [allowed, startCloudPlacement],
  );
  const cancel = useCallback(
    (...args: Parameters<typeof cancelCloudPlacement>) => {
      if (allowed()) cancelCloudPlacement(...args);
    },
    [allowed, cancelCloudPlacement],
  );
  return {
    ...state,
    start,
    cancel,
  };
}
