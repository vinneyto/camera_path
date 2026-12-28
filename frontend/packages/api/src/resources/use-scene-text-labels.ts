"use client";

import { useProjectId } from "@camera-path/store";
import { useListSceneTextLabels } from "../client/generated/client";

export function useSceneTextLabels() {
  return useListSceneTextLabels(useProjectId());
}
