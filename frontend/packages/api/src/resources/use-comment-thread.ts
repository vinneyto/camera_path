"use client";

import { useProjectId } from "@camera-path/store";
import {
  useGetCommentThread,
  type GetCommentThreadQueryResult,
} from "../client/generated/client";
import type { ApiError } from "../client/orval-fetch";

export function useCommentThread(pinId: string | undefined, canEdit: boolean) {
  const projectId = useProjectId();
  return useGetCommentThread<GetCommentThreadQueryResult, ApiError>(
    projectId,
    pinId ?? "",
    {
      query: {
        enabled: canEdit && pinId !== undefined,
        meta: { commentThreadProjectId: projectId },
        refetchOnMount: "always",
        retry: false,
      },
    },
  );
}
