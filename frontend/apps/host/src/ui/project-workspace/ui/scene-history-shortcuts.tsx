"use client";

import { useSceneHistoryShortcuts } from "./use-scene-history-shortcuts";

/** Keep history query and revision updates out of the workspace render. */
export function SceneHistoryShortcuts({
  projectId,
  active,
}: {
  projectId: string;
  active: boolean;
}) {
  useSceneHistoryShortcuts(projectId, active);
  return null;
}
