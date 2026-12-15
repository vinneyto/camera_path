"use client";

import {
  appendCommentThreadMessage,
  createCommentThread,
  type getCommentThreadResponseSuccess,
  type listCommentPinsResponseSuccess,
} from "@camera-path/api/client/generated/client";
import {
  ApiError,
  getLatestObservedProjectRevision,
  getProjectRevision,
} from "@camera-path/api/client/orval-fetch";
import { projectKeys } from "@camera-path/api/project/project-keys";
import { useProjectId } from "@camera-path/store";
import type {
  CommentThreadCreate,
  CommentThreadMessageCreate,
} from "@camera-path/types/api";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";

type Submission =
  | { kind: "create"; body: CommentThreadCreate }
  | { kind: "append"; pinId: string; body: CommentThreadMessageCreate };

export function useSubmitCommentThreadMessage() {
  const projectId = useProjectId();
  const client = useQueryClient();
  // Recovery resubmits the same immutable submission, even after changing pins.
  const originalRevisions = useRef(new WeakMap<Submission, number>());

  function revision(headers: Headers) {
    return Number(/^"(\d+)"$/.exec(headers.get("ETag") ?? "")?.[1] ?? -1);
  }

  const mutation = useMutation({
    retry: false,
    mutationFn: async ({
      projectId,
      submission,
    }: {
      projectId: string;
      submission: Submission;
    }) => {
      // Capture the same If-Match the generated transport will use below.
      const expectedRevision = getProjectRevision(projectId);
      if (
        expectedRevision !== undefined &&
        !originalRevisions.current.has(submission)
      ) {
        originalRevisions.current.set(submission, expectedRevision);
      }
      const response =
        submission.kind === "create"
          ? await createCommentThread(projectId, submission.body)
          : await appendCommentThreadMessage(
              projectId,
              submission.pinId,
              submission.body,
            );
      if (response.status !== 201) throw new Error("Could not save comment");
      return { response, expectedRevision };
    },
    onSuccess: async (
      {
        response: {
          data: { pin, message },
          headers,
        },
        expectedRevision,
      },
      { projectId, submission },
    ) => {
      const confirmed = revision(headers);
      const original = originalRevisions.current.get(submission);
      // A retry can commit for the first time, or return an old message at the
      // current revision. Only patch history when the receipt proves it is last.
      const isLatestMessage =
        confirmed > 0 &&
        (confirmed === (expectedRevision ?? -1) + 1 ||
          confirmed === (original ?? -1) + 1);
      if (
        !isLatestMessage ||
        confirmed < getLatestObservedProjectRevision(projectId)
      )
        return;
      const queryKey = projectKeys.commentThread(projectId, pin.id);
      // Discard a GET that started before the write, even on a cold cache.
      await client.cancelQueries({ queryKey, exact: true });
      const failure = client.getQueryState(queryKey)?.error;
      if (
        confirmed < getLatestObservedProjectRevision(projectId) ||
        (failure instanceof ApiError && failure.status === 404)
      )
        return;

      client.setQueryData<getCommentThreadResponseSuccess>(
        queryKey,
        (previous) => {
          if (previous && revision(previous.headers) >= confirmed)
            return previous;
          const messages = previous?.data.messages ?? [];
          return {
            status: 200,
            // A receipt isn't a full read at this revision. Let the revision
            // stream fetch any intervening messages or retry a failed refresh.
            headers: previous?.headers ?? new Headers(),
            data: {
              pin,
              messages: messages.some(({ id }) => id === message.id)
                ? messages
                : [...messages, message],
            },
          };
        },
      );
    },
    onSettled: (result, _error, { projectId, submission }) => {
      const pinId =
        result?.response.data.pin.id ??
        (submission.kind === "append" ? submission.pinId : undefined);
      const keys = [
        projectKeys.commentPins(projectId),
        projectKeys.detail(projectId),
        ...(pinId === undefined
          ? []
          : [projectKeys.commentThread(projectId, pinId)]),
      ];
      const refresh = Promise.all(
        keys.map((queryKey) =>
          client.invalidateQueries({ queryKey, exact: true }),
        ),
      );
      // Let the confirmed send finish now. Refresh the full thread in the
      // background; a rejected or lost response keeps the existing recovery path.
      if (!result) return refresh;
    },
  });
  return {
    submit: async (submission: Submission) => {
      const {
        response: { data, headers },
      } = await mutation.mutateAsync({
        projectId,
        submission,
      });
      const pins = client.getQueryData<listCommentPinsResponseSuccess>(
        projectKeys.commentPins(projectId),
      );
      // A newer scene snapshot can already know that this pin was removed.
      if (
        pins &&
        revision(headers) >= 0 &&
        revision(pins.headers) > revision(headers) &&
        !pins.data.some(({ id }) => id === data.pin.id)
      )
        return null;
      return data;
    },
    isPending: mutation.isPending,
    error: mutation.error,
    reset: mutation.reset,
  };
}
