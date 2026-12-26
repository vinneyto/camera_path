"use client";

import { useProjectId } from "@camera-path/store";
import {
  useGetCommentThread,
  useGetPublicCommentThread,
  type GetCommentThreadQueryResult,
  type GetPublicCommentThreadQueryResult,
} from "../client/generated/client";
import type { ApiError } from "../client/orval-fetch";

export function useCommentThread(pinId: string | undefined, canEdit: boolean) {
  const projectId = useProjectId();
  const editor = useGetCommentThread<GetCommentThreadQueryResult, ApiError>(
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
  const publicThread = useGetPublicCommentThread<
    GetPublicCommentThreadQueryResult,
    ApiError
  >(projectId, pinId ?? "", {
    query: {
      enabled: !canEdit && pinId !== undefined,
      meta: { commentThreadProjectId: projectId },
      refetchOnMount: "always",
      retry: false,
    },
    request: { credentials: "omit" },
  });
  // Distinct route/query keys keep private editor metadata out of the public
  // cache and keep signed-out reads working against an older API (404).
  return canEdit
    ? { ...editor, publicProjectId: undefined, legacyPublicFallback: false }
    : {
        ...publicThread,
        publicProjectId: projectId,
        legacyPublicFallback:
          publicThread.error?.status === 404 &&
          publicThread.error.payload?.detail === "Not Found",
      };
}
