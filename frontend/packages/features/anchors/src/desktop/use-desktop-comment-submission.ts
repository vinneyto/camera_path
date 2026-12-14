"use client";

import { useEditorActions } from "@camera-path/actions";
import { useSubmitCommentThreadMessage } from "@camera-path/actions/mutations/comment-pins/use-submit-comment-thread-message";
import {
  ApiError,
  ProjectRevisionUnavailableError,
} from "@camera-path/api/client/orval-fetch";
import type { CommentThreadMessageCreateMode } from "@camera-path/types/api";
import type { DesktopCommentSelection } from "@camera-path/types/editor-state";
import { useRef, useState } from "react";

type Submission = Parameters<
  ReturnType<typeof useSubmitCommentThreadMessage>["submit"]
>[0];

type Attempt = {
  selection: DesktopCommentSelection;
  submission: Submission;
  pending: boolean;
};

export type DesktopCommentSubmission = ReturnType<
  typeof useDesktopCommentSubmission
>;

export function useDesktopCommentSubmission(canEdit: boolean) {
  const { completeDesktopComment } = useEditorActions();
  const mutation = useSubmitCommentThreadMessage();
  // The overlay outlives the keyed composer. Keep just one unresolved write
  // there, not a collection of drafts or persistent browser state.
  const [attempt, setAttempt] = useState<Attempt>();
  const [deletedPin, setDeletedPin] = useState(false);
  const current = useRef<Attempt | undefined>(undefined);

  function track(next: Attempt | undefined) {
    current.current = next;
    setAttempt(next);
  }

  function matches(
    previous: Attempt,
    selection: DesktopCommentSelection,
    text: string,
    mode: CommentThreadMessageCreateMode,
  ) {
    const { body } = previous.submission;
    const sameTarget =
      previous.selection.kind === "comment" && selection.kind === "comment"
        ? previous.selection.id === selection.id
        : previous.selection === selection;
    return sameTarget && body.text === text && body.mode === mode;
  }

  async function send(
    selection: DesktopCommentSelection,
    submission: Submission,
    replay: boolean,
  ) {
    setDeletedPin(false);
    track({ selection, submission, pending: true });
    try {
      const saved = await mutation.submit(submission);
      track(undefined);
      if (selection.kind === "surface")
        completeDesktopComment(selection, saved.pin.id);
      return "saved";
    } catch (error) {
      // The backend retains the receipt after deleting the pin. This particular
      // 404 ends recovery without issuing another ID or recreating the pin.
      if (
        replay &&
        error instanceof ApiError &&
        error.status === 404 &&
        error.payload?.detail === "Comment pin not found"
      ) {
        track(undefined);
        setDeletedPin(true);
        return "deleted";
      }
      // Rejection of a retry does not prove that the original attempt failed.
      const rejected =
        error instanceof ProjectRevisionUnavailableError ||
        (error instanceof ApiError &&
          error.status >= 400 &&
          error.status < 500 &&
          error.status !== 408 &&
          error.status !== 499);
      if (!replay && rejected) {
        track(undefined);
        return error instanceof ApiError &&
          error.payload?.code === "revision_conflict"
          ? "conflict"
          : "rejected";
      }
      track({ selection, submission, pending: false });
      return "unconfirmed";
    }
  }

  async function submit(
    selection: DesktopCommentSelection,
    text: string,
    mode: CommentThreadMessageCreateMode,
  ) {
    const previous = current.current;
    if (!canEdit || !text || previous?.pending) return "blocked";
    if (previous) {
      if (!matches(previous, selection, text, mode)) return "blocked";
      return send(previous.selection, previous.submission, true);
    }
    const body = { text, mode, client_message_id: crypto.randomUUID() };
    return send(
      selection,
      selection.kind === "surface"
        ? {
            kind: "create",
            body: { ...body, position: [...selection.hit.position] },
          }
        : { kind: "append", pinId: selection.id, body },
      false,
    );
  }

  function retry() {
    const previous = current.current;
    if (canEdit && previous && !previous.pending) {
      return send(previous.selection, previous.submission, true);
    }
  }

  return {
    attempt,
    deletedPin,
    dismissDeletedPin: () => setDeletedPin(false),
    submit,
    retry,
    blocks: (
      selection: DesktopCommentSelection,
      text: string,
      mode: CommentThreadMessageCreateMode,
    ) => attempt !== undefined && !matches(attempt, selection, text, mode),
  };
}
