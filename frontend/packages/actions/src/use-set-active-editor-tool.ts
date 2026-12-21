"use client";
import { useEditorActions } from "./actions-provider";
import { useSceneWriteGuard } from "./use-scene-write-guard";
import type { EditorTool } from "@camera-path/types/editor-state";
import { useCallback } from "react";
export function useSetActiveEditorTool() {
  const { setActiveTool } = useEditorActions();
  const allowed = useSceneWriteGuard();
  return useCallback(
    (tool: EditorTool | null) => {
      if (allowed()) setActiveTool(tool);
    },
    [allowed, setActiveTool],
  );
}
