"use client";
import { useEditorActions } from "./actions-provider";
import { useSceneWriteGuard } from "./use-scene-write-guard";
import { useCallback } from "react";
export function useSetActiveEditorTool() {
  const { setActiveTool } = useEditorActions();
  const allowed = useSceneWriteGuard();
  return useCallback(
    (...args: Parameters<typeof setActiveTool>) => {
      if (allowed()) setActiveTool(...args);
    },
    [allowed, setActiveTool],
  );
}
