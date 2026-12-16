"use client";

import { useEditorActions } from "@camera-path/actions";
import { useSubmitCommentThreadMessage } from "@camera-path/actions/mutations/comment-pins/use-submit-comment-thread-message";
import {
  ApiError,
  ProjectRevisionUnavailableError,
} from "@camera-path/api/client/orval-fetch";
import { useDesktopCommentSelection } from "@camera-path/store";
import type { CommentAnnotationCreate } from "@camera-path/types/api";
import type { DesktopCommentSelection } from "@camera-path/types/editor-state";
import { useLayoutEffect, useRef, useState } from "react";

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

export function useDesktopCommentSubmission(owner: string | null) {
  const { completeDesktopComment } = useEditorActions();
  const activeSelection = useDesktopCommentSelection();
  const mutation = useSubmitCommentThreadMessage();
  // The overlay outlives the keyed composer. Keep just one unresolved write
  // there, not a collection of drafts or persistent browser state.
  const [attempt, setAttempt] = useState<Attempt>();
  const [deletedPin, setDeletedPin] = useState(false);
  const current = useRef<Attempt | undefined>(undefined);
  const conflict = useRef<Attempt | undefined>(undefined);
  const committedSelection = useRef(activeSelection);
  const completedDraftPin = useRef<string | undefined>(undefined);
  const [trackedOwner, setTrackedOwner] = useState(owner);
  if (trackedOwner !== owner) {
    setTrackedOwner(owner);
    setAttempt(undefined);
    setDeletedPin(false);
  }
  useLayoutEffect(
    () => () => {
      current.current = undefined;
      conflict.current = undefined;
    },
    [owner],
  );

  useLayoutEffect(() => {
    committedSelection.current = activeSelection;
    // The keyed thread has already read the handoff in its layout effect.
    completedDraftPin.current = undefined;
  }, [activeSelection]);

  function track(next: Attempt | undefined) {
    current.current = next;
    setAttempt(next);
  }

  function targets(previous: Attempt, selection: DesktopCommentSelection) {
    return previous.selection.kind === "comment" && selection.kind === "comment"
      ? previous.selection.id === selection.id
      : previous.selection === selection;
  }

  function matches(
    previous: Attempt,
    selection: DesktopCommentSelection,
    text: string,
  ) {
    return (
      targets(previous, selection) && previous.submission.body.text === text
    );
  }

  async function send(
    selection: DesktopCommentSelection,
    submission: Submission,
    replay: boolean,
  ) {
    setDeletedPin(false);
    const pending = { selection, submission, pending: true };
    track(pending);
    try {
      const saved = await mutation.submit(submission);
      if (current.current !== pending) return "blocked";
      track(undefined);
      if (!saved) {
        setDeletedPin(true);
        return "deleted";
      }
      if (selection.kind === "surface") {
        if (committedSelection.current === selection)
          completedDraftPin.current = saved.pin.id;
        completeDesktopComment(selection, saved.pin.id);
      }
      return "saved";
    } catch (error) {
      if (current.current !== pending) return "blocked";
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
        if (
          error instanceof ApiError &&
          error.payload?.code === "revision_conflict"
        ) {
          conflict.current = { selection, submission, pending: false };
          return "conflict";
        }
        return "rejected";
      }
      track({ selection, submission, pending: false });
      return "unconfirmed";
    }
  }

  async function submit(
    selection: DesktopCommentSelection,
    text: string,
    annotation?: CommentAnnotationCreate,
  ) {
    const previous = current.current;
    if (owner === null || !text || previous?.pending) return "blocked";
    if (previous) {
      if (!matches(previous, selection, text)) return "blocked";
      return send(previous.selection, previous.submission, true);
    }
    const stale = conflict.current;
    conflict.current = undefined;
    if (
      stale &&
      matches(stale, selection, text) &&
      stale.submission.body.annotation === annotation
    ) {
      return send(stale.selection, stale.submission, false);
    }
    const body = {
      text,
      client_message_id: crypto.randomUUID(),
      ...(annotation && { annotation }),
    };
    const submission: Submission =
      selection.kind === "surface"
        ? {
            kind: "create",
            body: {
              ...body,
              position: [...selection.hit.position],
              scene_object_id: selection.hit.sceneObjectId,
            },
          }
        : { kind: "append", pinId: selection.id, body };
    // Both the request and original PNG response must fit the hosted proxy.
    // Check UTF-8 including non-ASCII text and the full create/append envelope.
    if (
      annotation &&
      new TextEncoder().encode(JSON.stringify(submission.body)).byteLength >
        4_000_000
    ) {
      throw new Error(
        "This annotation is too large to send with this message.",
      );
    }
    return send(selection, submission, false);
  }

  function retry() {
    const previous = current.current;
    if (owner !== null && previous && !previous.pending) {
      return send(previous.selection, previous.submission, true);
    }
  }

  return {
    attempt,
    deletedPin,
    dismissDeletedPin: () => setDeletedPin(false),
    submit,
    retry,
    isSaveHandoff: (selection: DesktopCommentSelection) =>
      selection.kind === "comment" &&
      selection.id === completedDraftPin.current,
    isSubmitting: (selection: DesktopCommentSelection) =>
      attempt?.pending === true && targets(attempt, selection),
    ownsAttempt: (selection: DesktopCommentSelection) =>
      attempt !== undefined && targets(attempt, selection),
    blocks: (selection: DesktopCommentSelection, text: string) =>
      attempt !== undefined && !matches(attempt, selection, text),
  };
}
