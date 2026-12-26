"use client";

import { useProjectId } from "@camera-path/store";
import { useQuery } from "@tanstack/react-query";
import {
  getListCommentProposalVersionsQueryKey,
  listCommentProposalVersions,
} from "../client/generated/client";
import { ApiError } from "../client/orval-fetch";
import { REVIEWED_COMMENT_SESSION_HEADER } from "../identity/reviewed-comment-session";

export function useCommentProposalVersions(
  pinId: string,
  sessionId: string,
  enabled: boolean,
) {
  const projectId = useProjectId();
  return useQuery({
    queryKey: [
      ...getListCommentProposalVersionsQueryKey(projectId, pinId),
      sessionId,
    ],
    enabled,
    meta: { commentThreadProjectId: projectId, commentProposalPinId: pinId },
    refetchOnMount: "always",
    retry: false,
    queryFn: async ({ signal }) => {
      try {
        const result = await listCommentProposalVersions(projectId, pinId, {
          signal,
          cache: "no-store",
          headers: { [REVIEWED_COMMENT_SESSION_HEADER]: sessionId },
        });
        if (result.status !== 200)
          throw new ApiError(
            "Unexpected proposal history response",
            result.status,
          );
        return result;
      } catch (error) {
        // Query keeps its last data on refetch errors. Replace private data
        // on a definitive denial so a later outage cannot bring it back.
        if (error instanceof ApiError && error.status === 401)
          return { status: 401 } as const;
        throw error;
      }
    },
  });
}
