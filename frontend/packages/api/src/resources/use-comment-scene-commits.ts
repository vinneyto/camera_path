"use client";

import { useProjectId } from "@camera-path/store";
import {
  useListCommentSceneCommits,
  type ListCommentSceneCommitsQueryResult,
} from "../client/generated/client";
import type { ApiError } from "../client/orval-fetch";

export function useCommentSceneCommits(pinId: string) {
  const projectId = useProjectId();
  return useListCommentSceneCommits<
    ListCommentSceneCommitsQueryResult,
    ApiError
  >(projectId, pinId, {
    query: {
      // Private to the editor; also participates in project-revision catch-up.
      meta: { commentThreadProjectId: projectId },
      refetchOnMount: "always",
      refetchOnWindowFocus: "always",
      retry: false,
    },
  });
}
