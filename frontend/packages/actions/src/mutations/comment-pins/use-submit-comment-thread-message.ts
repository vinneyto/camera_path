"use client";

import {
  getAppendCommentThreadMessageUrl,
  getCreateCommentThreadUrl,
  getListLibraryAssetsQueryKey,
  type createCommentThreadResponse,
  type getCommentThreadResponseSuccess,
  type listCommentPinsResponseSuccess,
} from "@camera-path/api/client/generated/client";
import {
  ApiError,
  getLatestObservedProjectRevision,
  getProjectRevision,
  orvalFetchWithReviewedRevision,
  ProjectRevisionUnavailableError,
} from "@camera-path/api/client/orval-fetch";
import { editorSessionQueryKey } from "@camera-path/api/identity/editor-session-query-key";
import {
  REVIEWED_COMMENT_SESSION_HEADER,
  REVIEWED_COMMENT_SUFFIX,
} from "@camera-path/api/identity/reviewed-comment-session";
import { projectKeys } from "@camera-path/api/project/project-keys";
import { useProjectId } from "@camera-path/store";
import type {
  CommentThreadCreate,
  CommentThreadMessageCreate,
} from "@camera-path/types/api";
import { useQueryClient } from "@tanstack/react-query";
import { useSceneWriteMutation } from "../../use-scene-write-mutation";
import { useRef } from "react";
import { CommentDispatchBlockedError } from "./comment-dispatch-blocked-error";
import type { createPendingScenePreviewActions } from "../../create-pending-scene-preview-actions";

type Submission = (
  | { kind: "create"; body: CommentThreadCreate }
  | { kind: "append"; pinId: string; body: CommentThreadMessageCreate }
) & {
  serializedBody?: string;
  placementRevision?: number;
  reviewedSessionId?: string;
  canonicalSessionBoundSend?: boolean;
};
type DisplayReceipt = ReturnType<
  ReturnType<
    typeof createPendingScenePreviewActions
  >["beginCommentAfterRefresh"]
>;

export function useSubmitCommentThreadMessage(
  display?: Pick<
    ReturnType<typeof createPendingScenePreviewActions>,
    "captureCommentAfterRefresh" | "beginCommentAfterRefresh"
  >,
) {
  const projectId = useProjectId();
  const client = useQueryClient();
  // Recovery resubmits the same immutable submission, even after changing pins.
  const originalRevisions = useRef(new WeakMap<Submission, number>());
  const wireRevisions = useRef(new WeakMap<Submission, number>());

  function revision(headers: Headers) {
    return Number(/^"(\d+)"$/.exec(headers.get("ETag") ?? "")?.[1] ?? -1);
  }

  const mutation = useSceneWriteMutation({
    retry: false,
    mutationFn: async (
      {
        projectId,
        submission,
        assertDispatch,
        holdAfter,
      }: {
        projectId: string;
        submission: Submission;
        assertDispatch?: () => false | void;
        holdAfter?: (revision: number) => DisplayReceipt;
      },
      _context,
      assertAllowed,
    ) => {
      // Reconcile ambiguous attachments against the revision actually sent.
      // Plain notes keep the existing retry with the most recently read ETag.
      const hasFiles = Boolean(submission.body.file_attachments?.length);
      const expectedRevision =
        submission.placementRevision ??
        (hasFiles ||
        submission.body.annotation ||
        submission.body.attachments?.length
          ? wireRevisions.current.get(submission)
          : undefined) ??
        getProjectRevision(projectId);
      const url =
        submission.kind === "create"
          ? getCreateCommentThreadUrl(projectId)
          : getAppendCommentThreadMessageUrl(projectId, submission.pinId);
      const body = submission.serializedBody ?? JSON.stringify(submission.body);
      // TanStack may start a queued mutation much later. Authorize the exact
      // dispatch before handing the prepared request to the transport.
      assertAllowed();
      let mayHoldAfter: boolean;
      try {
        mayHoldAfter = assertDispatch?.() !== false;
      } catch (cause) {
        throw new CommentDispatchBlockedError(
          cause instanceof Error
            ? cause.message
            : "This comment draft is no longer active.",
          { cause },
        );
      }
      if (expectedRevision === undefined) {
        throw new ProjectRevisionUnavailableError(
          "Project revision is unavailable; reload the project before editing.",
        );
      }
      if (!originalRevisions.current.has(submission)) {
        originalRevisions.current.set(submission, expectedRevision);
      }
      wireRevisions.current.set(submission, expectedRevision);
      const session = client.getQueryData(editorSessionQueryKey);
      const { reviewedSessionId } = submission;
      const reviewed = reviewedSessionId !== undefined;
      const finishDisplay = mayHoldAfter
        ? holdAfter?.(expectedRevision)
        : undefined;
      try {
        const response =
          await orvalFetchWithReviewedRevision<createCommentThreadResponse>(
            reviewed && !submission.canonicalSessionBoundSend
              ? url + REVIEWED_COMMENT_SUFFIX
              : url,
            {
              method: "POST",
              headers: {
                "If-Match": `"${expectedRevision}"`,
                ...(reviewed && {
                  [REVIEWED_COMMENT_SESSION_HEADER]: reviewedSessionId,
                }),
              },
              body,
            },
          );
        if (response.status !== 201) throw new Error("Could not save comment");
        if (
          hasFiles &&
          response.data.message.file_attachments?.length !==
            submission.body.file_attachments?.length
        ) {
          throw new Error(
            "The save receipt did not confirm the original files",
          );
        }
        finishDisplay?.({
          revision: revision(response.headers),
          pinId: response.data.pin.id,
        });
        return { response, expectedRevision, session };
      } catch (error) {
        finishDisplay?.();
        if (
          !hasFiles &&
          error instanceof ApiError &&
          error.payload?.code === "revision_conflict"
        ) {
          wireRevisions.current.delete(submission);
          originalRevisions.current.delete(submission);
        }
        throw error;
      }
    },
    onSuccess: async (
      {
        response: {
          data: { pin, message },
          headers,
        },
        expectedRevision,
        session,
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
        session !== client.getQueryData(editorSessionQueryKey) ||
        client.getQueryState(editorSessionQueryKey)?.status === "error" ||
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
    onSettled: (result, error, { projectId, submission }) => {
      if (error instanceof CommentDispatchBlockedError) return;
      if (
        result?.response.data.message.attachments?.length ||
        result?.response.data.message.file_attachments?.length
      ) {
        void client.invalidateQueries({
          queryKey: getListLibraryAssetsQueryKey(),
        });
      }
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
  async function submitWithReceipt(
    submission: Submission,
    assertDispatch?: () => false | void,
  ) {
    const ownsAfter = display?.captureCommentAfterRefresh();
    function holdAfter(revision: number) {
      if (!ownsAfter?.()) return;
      return display?.beginCommentAfterRefresh(
        projectId,
        revision,
        submission.kind === "create"
          ? submission.body
          : { pinId: submission.pinId },
      );
    }
    const {
      response: { data, headers },
    } = await mutation.mutateAsync({
      projectId,
      submission,
      assertDispatch,
      holdAfter,
    });
    const pins = client.getQueryData<listCommentPinsResponseSuccess>(
      projectKeys.commentPins(projectId),
    );
    // Keep the accepted receipt even when a newer scene snapshot disproves
    // its active pin. Group recovery can then use only that key for a read.
    const pinMissing = Boolean(
      pins &&
      revision(headers) >= 0 &&
      revision(pins.headers) > revision(headers) &&
      !pins.data.some(({ id }) => id === data.pin.id),
    );
    return { data, headers, pinMissing };
  }
  return {
    submitWithReceipt,
    submit: async (
      submission: Submission,
      assertDispatch?: () => false | void,
    ) => {
      const { data, pinMissing } = await submitWithReceipt(
        submission,
        assertDispatch,
      );
      return pinMissing ? null : data;
    },
    isPending: mutation.isPending,
    error: mutation.error,
    reset: mutation.reset,
  };
}
