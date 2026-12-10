"use client";

import { useProjectId } from "@camera-path/store";
import { useListCommentPins } from "../client/generated/client";

export function useCommentPins(enabled: boolean) {
  const projectId = useProjectId();
  return useListCommentPins(projectId, { query: { enabled } });
}
