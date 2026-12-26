"use client";

import { useProjectId } from "@camera-path/store";
import {
  getListCommentProposalVersionsQueryKey,
  useListCommentProposalVersions,
  type ListCommentProposalVersionsQueryResult,
} from "../client/generated/client";
import type { ApiError } from "../client/orval-fetch";
import { REVIEWED_COMMENT_SESSION_HEADER } from "../identity/reviewed-comment-session";

export function useCommentProposalVersions(
  pinId: string,
  sessionId: string,
  enabled: boolean,
) {
  const projectId = useProjectId();
  return useListCommentProposalVersions<
    ListCommentProposalVersionsQueryResult,
    ApiError
  >(projectId, pinId, {
    query: {
      queryKey: [
        ...getListCommentProposalVersionsQueryKey(projectId, pinId),
        sessionId,
      ],
      enabled,
      meta: { commentThreadProjectId: projectId, commentProposalPinId: pinId },
      refetchOnMount: "always",
      retry: false,
    },
    request: {
      cache: "no-store",
      headers: { [REVIEWED_COMMENT_SESSION_HEADER]: sessionId },
    },
  });
}
