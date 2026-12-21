"use client";

import { useEditorActions } from "@camera-path/actions";
import { CommentDispatchBlockedError } from "@camera-path/actions/mutations/comment-pins/comment-dispatch-blocked-error";
import { useSubmitCommentThreadMessage } from "@camera-path/actions/mutations/comment-pins/use-submit-comment-thread-message";
import {
  ApiError,
  ProjectRevisionUnavailableError,
} from "@camera-path/api/client/orval-fetch";
import type {
  CommentAnnotationCreate,
  CommentFileUpload,
  CommentPin,
} from "@camera-path/types/api";
import {
  MAX_COMMENT_TEXT_LENGTH,
  type DesktopCommentSelection,
  type MobilePointSelection,
} from "@camera-path/types/editor-state";
import { useLayoutEffect, useRef, useState } from "react";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { MAX_COMMENT_REQUEST_BYTES } from "./comment-file-limits";

type Submission = Parameters<
  ReturnType<typeof useSubmitCommentThreadMessage>["submit"]
>[0];

type Target = DesktopCommentSelection | MobilePointSelection;
export type CommentAttempt<T extends Target = Target> = {
  selection: T;
  submission: Submission;
  pending: boolean;
};

export type CommentSubmission<T extends Target> = ReturnType<
  typeof useCommentSubmission<T>
>;

export function useCommentSubmission<T extends Target>(
  owner: string | null,
  onCreate: (selection: T, pin: CommentPin, annotated: boolean) => void,
) {
  const mutation = useSubmitCommentThreadMessage();
  const { isCommentScenePreviewActive } = useEditorActions();
  const { frameCapture } = useViewportServices();
  // The overlay outlives the keyed composer. Keep just one unresolved write
  // there, not a collection of drafts or persistent browser state.
  const [attempt, setAttempt] = useState<CommentAttempt<T>>();
  const [review, setReview] = useState<CommentAttempt<T>>();
  const [deletedPin, setDeletedPin] = useState(false);
  const current = useRef<CommentAttempt<T> | undefined>(undefined);
  const conflict = useRef<CommentAttempt<T> | undefined>(undefined);
  const [trackedOwner, setTrackedOwner] = useState(owner);
  if (trackedOwner !== owner) {
    setTrackedOwner(owner);
    setAttempt(undefined);
    setReview(undefined);
    setDeletedPin(false);
  }
  useLayoutEffect(
    () => () => {
      current.current = undefined;
      conflict.current = undefined;
    },
    [owner],
  );

  function track(next: CommentAttempt<T> | undefined) {
    current.current = next;
    setAttempt(next);
  }

  function targets(previous: CommentAttempt<T>, selection: T) {
    return previous.selection.kind === "comment" && selection.kind === "comment"
      ? previous.selection.id === selection.id
      : previous.selection === selection;
  }

  function matches(previous: CommentAttempt<T>, selection: T, text: string) {
    return (
      targets(previous, selection) && previous.submission.body.text === text
    );
  }

  async function send(
    selection: T,
    submission: Submission,
    replay: boolean,
    assertDispatch?: () => void,
  ) {
    const previous = current.current;
    setDeletedPin(false);
    const pending = { selection, submission, pending: true };
    track(pending);
    try {
      const saved = await (assertDispatch
        ? mutation.submit(submission, assertDispatch)
        : mutation.submit(submission));
      if (current.current !== pending) return "blocked";
      track(undefined);
      if (!saved) {
        setDeletedPin(true);
        return "deleted";
      }
      if (selection.kind === "surface") {
        onCreate(selection, saved.pin, Boolean(submission.body.annotation));
      }
      return "saved";
    } catch (error) {
      if (error instanceof CommentDispatchBlockedError) {
        if (current.current === pending) track(previous);
        if (assertDispatch) throw error;
        return "blocked";
      }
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
      const revisionConflict =
        error instanceof ApiError &&
        error.payload?.code === "revision_conflict";
      // For file submissions the wire ETag is fixed, and the backend checks a
      // matching receipt before evaluating staleness. A revision conflict on
      // that exact replay means it did not commit. A fresh explicit send can
      // review the new revision; transport failures remain ambiguous.
      if (
        rejected &&
        (!replay ||
          (revisionConflict && submission.body.file_attachments?.length))
      ) {
        track(undefined);
        if (revisionConflict) {
          const stale = { selection, submission, pending: false };
          if (replay && selection.kind === "comment") setReview(stale);
          else conflict.current = stale;
          return "conflict";
        }
        if (error instanceof ApiError && error.status === 413)
          return "too-large";
        if (
          error instanceof ApiError &&
          error.payload?.code === "invalid_comment_file"
        )
          return "invalid-files";
        return "rejected";
      }
      track({ selection, submission, pending: false });
      return "unconfirmed";
    }
  }

  async function submit(
    selection: T,
    text: string,
    annotation?: CommentAnnotationCreate,
    files?: CommentFileUpload[],
    assertDispatch?: () => void,
  ) {
    const previous = current.current;
    if (
      owner === null ||
      !text ||
      text.length > MAX_COMMENT_TEXT_LENGTH ||
      isCommentScenePreviewActive() ||
      previous?.pending ||
      review
    )
      return "blocked";
    if (previous) {
      if (
        !matches(previous, selection, text) ||
        previous.submission.body.file_attachments !== files
      )
        return "blocked";
      return send(
        previous.selection,
        previous.submission,
        true,
        assertDispatch,
      );
    }
    const stale = conflict.current;
    conflict.current = undefined;
    if (
      stale &&
      matches(stale, selection, text) &&
      stale.submission.body.annotation === annotation &&
      stale.submission.body.file_attachments === files
    ) {
      // New review, same immutable content and UUID. Use a new wrapper so
      // the mutation reads the current ETag rather than the old wire ETag.
      return send(
        stale.selection,
        { ...stale.submission },
        false,
        assertDispatch,
      );
    }
    // A frozen annotation has its own replay pose. Plain text captures only
    // the most recently rendered camera (no framebuffer read or image upload).
    const sceneView = annotation ? undefined : frameCapture.readView();
    const body = {
      text,
      client_message_id: crypto.randomUUID(),
      ...(annotation && { annotation }),
      ...(sceneView && { scene_view: sceneView }),
      ...(files?.length && { file_attachments: files }),
    };
    const submission: Submission =
      selection.kind === "surface"
        ? {
            kind: "create",
            body: {
              ...body,
              position: [...selection.hit.position],
              scene_object_id:
                "modelId" in selection
                  ? selection.modelId
                  : selection.hit.sceneObjectId,
            },
          }
        : { kind: "append", pinId: selection.id, body };
    if (annotation || files?.length) {
      // Measure the exact UTF-8 body and keep that same string for any replay.
      const serializedBody = JSON.stringify(submission.body);
      if (
        new TextEncoder().encode(serializedBody).byteLength >
        MAX_COMMENT_REQUEST_BYTES
      ) {
        return "too-large";
      }
      if (files?.length)
        return send(
          selection,
          { ...submission, serializedBody },
          false,
          assertDispatch,
        );
    }
    return send(selection, submission, false, assertDispatch);
  }

  function retry() {
    const previous = current.current;
    if (
      owner !== null &&
      !isCommentScenePreviewActive() &&
      previous &&
      !previous.pending
    ) {
      return send(previous.selection, previous.submission, true);
    }
  }

  async function sendReviewedReply(selection: T) {
    if (
      !review ||
      owner === null ||
      isCommentScenePreviewActive() ||
      current.current ||
      !targets(review, selection) ||
      review.submission.kind !== "append"
    )
      return;
    // The exact receipt replay proved there was no write. Only this explicit
    // review can start a fresh submission, with a new UUID and a fresh ETag.
    const body = {
      ...review.submission.body,
      client_message_id: crypto.randomUUID(),
    };
    setReview(undefined);
    const result = await send(
      review.selection,
      { ...review.submission, body, serializedBody: JSON.stringify(body) },
      false,
    );
    if (
      [
        "blocked",
        "conflict",
        "rejected",
        "invalid-files",
        "too-large",
      ].includes(result)
    ) {
      conflict.current = undefined;
      setReview(review);
    }
    return result;
  }

  return {
    attempt,
    review,
    deletedPin,
    dismissDeletedPin: () => setDeletedPin(false),
    discardReview: () => setReview(undefined),
    isReviewTarget: (selection: T) =>
      review !== undefined && targets(review, selection),
    sendReviewedReply,
    submit,
    retry,
    isSubmitting: (selection: T) =>
      attempt?.pending === true && targets(attempt, selection),
    ownsAttempt: (selection: T) =>
      attempt !== undefined && targets(attempt, selection),
    blocks: (selection: T, text: string, files?: CommentFileUpload[]) =>
      review !== undefined ||
      (attempt !== undefined &&
        (!matches(attempt, selection, text) ||
          attempt.submission.body.file_attachments !== files)),
  };
}
