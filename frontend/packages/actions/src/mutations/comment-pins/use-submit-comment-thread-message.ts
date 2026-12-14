"use client";

import {
  appendCommentThreadMessage,
  createCommentThread,
} from "@camera-path/api/client/generated/client";
import { projectKeys } from "@camera-path/api/project/project-keys";
import { useProjectId } from "@camera-path/store";
import type {
  CommentThreadCreate,
  CommentThreadMessageCreate,
} from "@camera-path/types/api";
import { useMutation, useQueryClient } from "@tanstack/react-query";

type Submission =
  | { kind: "create"; body: CommentThreadCreate }
  | { kind: "append"; pinId: string; body: CommentThreadMessageCreate };

export function useSubmitCommentThreadMessage() {
  const projectId = useProjectId();
  const client = useQueryClient();
  const mutation = useMutation({
    retry: false,
    mutationFn: async ({
      projectId,
      submission,
    }: {
      projectId: string;
      submission: Submission;
    }) => {
      const response =
        submission.kind === "create"
          ? await createCommentThread(projectId, submission.body)
          : await appendCommentThreadMessage(
              projectId,
              submission.pinId,
              submission.body,
            );
      if (response.status !== 201) throw new Error("Could not save comment");
      return response.data;
    },
    onSettled: async (result, _error, { projectId, submission }) => {
      const pinId =
        result?.pin.id ??
        (submission.kind === "append" ? submission.pinId : undefined);
      const keys = [
        projectKeys.commentPins(projectId),
        projectKeys.detail(projectId),
        ...(pinId === undefined
          ? []
          : [projectKeys.commentThread(projectId, pinId)]),
      ];
      // A stale revision or lost response still needs a read, never an automatic write retry.
      await Promise.all(
        keys.map((queryKey) =>
          client.invalidateQueries({ queryKey, exact: true }),
        ),
      );
    },
  });
  return {
    submit: (submission: Submission) =>
      mutation.mutateAsync({ projectId, submission }),
    isPending: mutation.isPending,
    error: mutation.error,
    reset: mutation.reset,
  };
}
