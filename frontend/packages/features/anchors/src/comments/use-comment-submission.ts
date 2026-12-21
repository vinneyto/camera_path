"use client";

import { useSubmitCommentThreadMessage } from "@camera-path/actions/mutations/comment-pins/use-submit-comment-thread-message";
import { SceneWriteRetiredError } from "@camera-path/actions/use-scene-write-mutation";
import { useSceneWriteGuard } from "@camera-path/actions/use-scene-write-guard";
import { useOnSceneWriteRetirement } from "@camera-path/actions/use-on-scene-write-retirement";
import {
  ApiError,
  ProjectRevisionUnavailableError,
} from "@camera-path/api/client/orval-fetch";
import type {
  CommentAnnotationCreate,
  CommentPin,
} from "@camera-path/types/api";
import type {
  DesktopCommentSelection,
  MobilePointSelection,
} from "@camera-path/types/editor-state";
import { useLayoutEffect, useRef, useState } from "react";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";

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
  const allowed = useSceneWriteGuard();
  const { frameCapture } = useViewportServices();
  // The overlay outlives the keyed composer. Keep just one unresolved write
  // there, not a collection of drafts or persistent browser state.
  const [attempt, setAttempt] = useState<CommentAttempt<T>>();
  const [deletedPin, setDeletedPin] = useState(false);
  const current = useRef<CommentAttempt<T> | undefined>(undefined);
  const conflict = useRef<CommentAttempt<T> | undefined>(undefined);
  useOnSceneWriteRetirement(() => {
    conflict.current = undefined;
  });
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

  async function send(selection: T, submission: Submission, replay: boolean) {
    if (!allowed()) return "blocked";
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
        onCreate(selection, saved.pin, Boolean(submission.body.annotation));
      }
      return "saved";
    } catch (error) {
      if (current.current !== pending) return "blocked";
      if (error instanceof SceneWriteRetiredError) {
        // A rejected dispatch isn't an ambiguous server receipt. Keep the text
        // and, for an existing recovery, leave the original attempt available.
        track(replay ? { selection, submission, pending: false } : undefined);
        return "blocked";
      }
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
    selection: T,
    text: string,
    annotation?: CommentAnnotationCreate,
  ) {
    const previous = current.current;
    if (!allowed() || owner === null || !text || previous?.pending)
      return "blocked";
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
    // A frozen annotation has its own replay pose. Plain text captures only
    // the most recently rendered camera (no framebuffer read or image upload).
    const sceneView = annotation ? undefined : frameCapture.readView();
    const body = {
      text,
      client_message_id: crypto.randomUUID(),
      ...(annotation && { annotation }),
      ...(sceneView && { scene_view: sceneView }),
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
    isSubmitting: (selection: T) =>
      attempt?.pending === true && targets(attempt, selection),
    ownsAttempt: (selection: T) =>
      attempt !== undefined && targets(attempt, selection),
    blocks: (selection: T, text: string) =>
      attempt !== undefined && !matches(attempt, selection, text),
  };
}
